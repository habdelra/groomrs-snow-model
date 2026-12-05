import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import { BlockedError } from '../errors.ts';
import type { ModelPoint, Resort } from '../resorts/registry.ts';
import { addDays } from '../season.ts';
import type {
  HourlyWeather,
  OpenMeteoClient,
  WeatherSeries,
} from '../weather/open-meteo.ts';
import { stationId, toSmet } from '../weather/smet.ts';
import {
  COLUMN_THRESHOLD_CM,
  divergenceRestart,
  type ColumnReason,
} from './column.ts';
import { bareGroundSno, renderIni } from './config.ts';
import { parseMet, parsePro, type MetHour, type Profile } from './parse.ts';
import { runSnowpack, SnowpackComputationError } from './runner.ts';

export type RunKind = 'spinup' | 'advance' | 'forecast';

// Forcing variables SNOWPACK cannot run without. Short holes are bridged by
// MeteoIO's resampling; a run with more than this share missing is blocked.
const REQUIRED: Array<keyof HourlyWeather> = [
  'airTempC',
  'relativeHumidityPct',
  'windSpeedMs',
  'shortwaveWm2',
  'precipitationMm',
];
const MAX_MISSING_FRACTION = 0.1;

export interface Gap {
  variable: string;
  missingHours: number;
  totalHours: number;
}

export interface PointRunResult {
  runId: string;
  runDir: string;
  weather: WeatherSeries;
  // Weather inside [from, to], the hours the run simulated.
  forcing: HourlyWeather[];
  gaps: Gap[];
  met: MetHour[];
  profiles: Profile[];
  outputSnoPath: string;
  files: string[];
  durationMs: number;
}

// A run whose SNOWPACK computation failed. `partial` holds what it produced
// before stopping: the full forcing, and the modelled hours up to the failure.
export class ModelDivergedError extends Error {
  readonly failedAt: Date | null;
  readonly line: string;
  readonly partial: PointRunResult;
  constructor(cause: SnowpackComputationError, partial: PointRunResult) {
    super(cause.message, { cause });
    this.name = 'ModelDivergedError';
    this.failedAt = cause.failedAt;
    this.line = cause.line;
    this.partial = partial;
  }
}

// A snow column dropped to bare ground: a saved state that had melted through
// the column threshold, or a run restarted after SNOWPACK failed on a thin
// snowpack.
export interface BareGroundRestart {
  at: string;
  // The depth that was dropped.
  snowDepthCm: number;
  reason: ColumnReason;
  // SNOWPACK's error line, for a run that failed.
  message: string | null;
}

export interface PointRunDeps {
  config: Config;
  openMeteo: OpenMeteoClient;
  iniTemplate: string;
}

// One SNOWPACK execution for one model point, from a saved state at `from`
// to `to`, in its own run directory holding the exact inputs and outputs.
export async function runPoint(
  deps: PointRunDeps,
  opts: {
    resort: Resort;
    point: ModelPoint;
    from: Date;
    to: Date;
    initialSno: string;
    profileIntervalHours: number | null;
    // Grooming and machine snow for this run; left out for natural snow.
    managed?: {
      groomingHourUtc: number | null;
      techHours: ReadonlySet<string>;
      techMmPerStep: number;
    };
  },
): Promise<PointRunResult> {
  const { resort, point, from, to } = opts;
  const runId = randomUUID();
  const runDir = join(deps.config.dataDir, 'runs', runId);
  const inputDir = join(runDir, 'input');
  const outputDir = join(runDir, 'output');
  await mkdir(inputDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });

  // Forcing starts a day early: MeteoIO needs data before the state's
  // ProfileDate to accumulate the first precipitation step.
  const weather = await deps.openMeteo.hourly(
    resort,
    point,
    addDays(from, -1),
    to,
  );
  const forcing = weather.hours.filter(
    (h) => h.time >= from.toISOString() && h.time <= to.toISOString(),
  );
  const gaps = findGaps(forcing);
  const blocking = gaps.filter(
    (g) =>
      REQUIRED.includes(g.variable as keyof HourlyWeather) &&
      g.missingHours / g.totalHours > MAX_MISSING_FRACTION,
  );
  if (blocking.length) {
    throw new BlockedError(
      'weather_coverage',
      `weather for ${resort.id}/${point.id} is missing required variables over ${from.toISOString()}..${to.toISOString()}`,
      blocking,
    );
  }
  // A long window can end past the newest forecast run (ECMWF's runs reach
  // 15 days but can be published late). Required weather that stops before
  // the window ends is never bridged: SNOWPACK would stop early. Block it, and
  // name the last complete hour so the caller can shorten the window.
  const lastComplete = lastCompleteHour(forcing);
  if (forcing.length && lastComplete !== forcing.at(-1)!.time) {
    throw new BlockedError(
      'weather_coverage',
      `weather for ${resort.id}/${point.id} ends at ${lastComplete ?? from.toISOString()}, before the window's end ${to.toISOString()}; shorten horizonHours`,
      gaps.filter((g) => REQUIRED.includes(g.variable as keyof HourlyWeather)),
    );
  }

  const station = stationId(point);
  await writeFile(
    join(inputDir, `${station}.smet`),
    toSmet(
      resort,
      point,
      weather.hours,
      opts.managed?.techHours.size
        ? {
            hours: opts.managed.techHours,
            mmPerStep: opts.managed.techMmPerStep,
          }
        : undefined,
    ),
  );
  await writeFile(join(inputDir, `${station}.sno`), opts.initialSno);
  const iniPath = join(runDir, 'io.ini');
  await writeFile(
    iniPath,
    renderIni(deps.iniTemplate, {
      station,
      inputDir,
      outputDir,
      profileIntervalHours: opts.profileIntervalHours,
      ...(opts.managed
        ? {
            managed: {
              groomingHourUtc: opts.managed.groomingHourUtc,
              technicalSnow: opts.managed.techHours.size > 0,
            },
          }
        : {}),
    }),
  );
  await writeFile(
    join(runDir, 'weather-sources.json'),
    JSON.stringify(weather.sources, null, 2),
  );

  const outputSmetPath = join(outputDir, `${station}_run.smet`);
  const outputs = async () => {
    const met = (await exists(outputSmetPath))
      ? parseMet(await readFile(outputSmetPath, 'utf8')).filter(
          (h) => h.time >= from.toISOString() && h.time <= to.toISOString(),
        )
      : [];
    const proPath = join(outputDir, `${station}_run.pro`);
    const profiles =
      opts.profileIntervalHours === null || !(await exists(proPath))
        ? []
        : parsePro(await readFile(proPath, 'utf8'));
    return { met, profiles, files: (await readdir(outputDir)).sort() };
  };
  let run: Awaited<ReturnType<typeof runSnowpack>>;
  const started = Date.now();
  try {
    run = await runSnowpack({
      bin: deps.config.snowpackBin,
      runDir,
      iniPath,
      end: to,
      timeoutMs: deps.config.snowpackTimeoutMs,
      outputSmetPath,
    });
  } catch (err) {
    if (!(err instanceof SnowpackComputationError)) throw err;
    throw new ModelDivergedError(err, {
      runId,
      runDir,
      weather,
      forcing,
      gaps,
      ...(await outputs()),
      outputSnoPath: join(outputDir, `${station}_run.sno`),
      durationMs: Date.now() - started,
    });
  }

  const { met, profiles, files } = await outputs();
  return {
    runId,
    runDir,
    weather,
    forcing,
    gaps,
    met,
    profiles,
    outputSnoPath: join(outputDir, `${station}_run.sno`),
    files,
    durationMs: run.durationMs,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export interface ResilientRun extends PointRunResult {
  // When the run was restarted from bare ground (the final run's start).
  startedAt: Date;
  restarts: BareGroundRestart[];
  // Runs that stopped on a failed computation, cut at the restart.
  failedRuns: Array<{ run: PointRunResult; from: Date; to: Date }>;
}

// Bare-ground restarts allowed within one run.
const MAX_RESTARTS = 3;

// runPoint, but a run that fails on a thin snowpack (below the column
// threshold where it failed) starts again from bare ground at the last hour
// before the failure. SNOWPACK's numerics can diverge on a centimetre or two
// of melting snow (issue #11); dropping that snow loses nothing a rider could
// use. A failure on a deeper column is thrown as ModelDivergedError.
export async function runPointResilient(
  deps: PointRunDeps,
  opts: Parameters<typeof runPoint>[1] & { startDepthCm: number },
  thresholdCm = COLUMN_THRESHOLD_CM,
): Promise<ResilientRun> {
  const restarts: BareGroundRestart[] = [];
  const failedRuns: ResilientRun['failedRuns'] = [];
  const pieces: PointRunResult[] = [];
  let from = opts.from;
  let initialSno = opts.initialSno;
  let startDepthCm = opts.startDepthCm;
  for (;;) {
    try {
      const run = await runPoint(deps, { ...opts, from, initialSno });
      const joined = pieces.reduceRight((acc, p) => joinRuns(p, acc), run);
      return {
        ...joined,
        runId: run.runId,
        runDir: run.runDir,
        files: run.files,
        outputSnoPath: run.outputSnoPath,
        startedAt: from,
        restarts,
        failedRuns,
      };
    } catch (err) {
      if (!(err instanceof ModelDivergedError)) throw err;
      if (restarts.length >= MAX_RESTARTS) throw err;
      const r = divergenceRestart(
        err.failedAt,
        err.partial.met,
        from,
        startDepthCm,
      );
      if (r.snowDepthCm >= thresholdCm) throw err;
      const before = <T extends { time: string }>(rows: T[]) =>
        rows.filter((x) => x.time < r.at.toISOString());
      pieces.push({
        ...err.partial,
        forcing: before(err.partial.forcing),
        met: before(err.partial.met),
        profiles: before(err.partial.profiles),
      });
      failedRuns.push({ run: err.partial, from, to: r.at });
      restarts.push({
        at: r.at.toISOString(),
        snowDepthCm: r.snowDepthCm,
        reason: 'model_diverged',
        message: err.line,
      });
      from = r.at;
      initialSno = bareGroundSno(opts.resort, opts.point, r.at);
      startDepthCm = 0;
    }
  }
}

// Two back-to-back runs of one point as one: the second starts at the hour
// the first ended on (or later), so an hour is never kept twice.
export function joinRuns(a: PointRunResult, b: PointRunResult): PointRunResult {
  const after = <T extends { time: string }>(rows: T[], last?: T): T[] =>
    last ? rows.filter((r) => r.time > last.time) : rows;
  const forcing = [...a.forcing, ...after(b.forcing, a.forcing.at(-1))];
  return {
    ...a,
    forcing,
    met: [...a.met, ...after(b.met, a.met.at(-1))],
    profiles: [...a.profiles, ...after(b.profiles, a.profiles.at(-1))],
    gaps: findGaps(forcing),
    weather: {
      ...a.weather,
      retrievedAt:
        a.weather.retrievedAt < b.weather.retrievedAt
          ? a.weather.retrievedAt
          : b.weather.retrievedAt,
    },
    outputSnoPath: b.outputSnoPath,
    durationMs: a.durationMs + b.durationMs,
  };
}

// The last hour that has every required variable, or null when none does.
export function lastCompleteHour(hours: HourlyWeather[]): string | null {
  for (let i = hours.length - 1; i >= 0; i--) {
    const h = hours[i]!;
    if (REQUIRED.every((v) => h[v] !== null)) return h.time;
  }
  return null;
}

export function findGaps(hours: HourlyWeather[]): Gap[] {
  if (!hours.length) return [];
  const keys = Object.keys(hours[0]!).filter((k) => k !== 'time') as Array<
    keyof HourlyWeather
  >;
  return keys
    .map((variable) => ({
      variable,
      missingHours: hours.filter((h) => h[variable] === null).length,
      totalHours: hours.length,
    }))
    .filter((g) => g.missingHours > 0);
}
