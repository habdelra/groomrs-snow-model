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
  // Set by runPointResilient when it gives up: where the failing run
  // started, and what it tried before, so the caller can record all of it.
  startedAt: Date | null = null;
  restarts: BareGroundRestart[] = [];
  fallbacks: StabilityFallback[] = [];
  stepFallbacks: StepFallback[] = [];
  failedRuns: Array<{ run: PointRunResult; from: Date; to: Date }> = [];
  constructor(cause: SnowpackComputationError, partial: PointRunResult) {
    super(cause.message, { cause });
    this.name = 'ModelDivergedError';
    this.failedAt = cause.failedAt;
    this.line = cause.line;
    this.partial = partial;
  }
}

// A run repeated with ATMOSPHERIC_STABILITY = NEUTRAL after it failed on a
// column too deep to drop.
export interface StabilityFallback {
  from: string;
  to: string;
  stability: 'NEUTRAL';
  // SNOWPACK's error line from the failed attempt.
  message: string;
}

// A run repeated with a shorter calculation step after it failed on a column
// too deep to drop.
export interface StepFallback {
  from: string;
  to: string;
  stepMinutes: number;
  // SNOWPACK's error line from the failed attempt.
  message: string;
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
    // Overrides the template's ATMOSPHERIC_STABILITY for this run only.
    stability?: 'NEUTRAL';
    // Overrides the template's calculation step for this run only.
    stepMinutes?: number;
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
      ...(opts.stability ? { stability: opts.stability } : {}),
      ...(opts.stepMinutes ? { stepMinutes: opts.stepMinutes } : {}),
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
  // When the final run started (later than `from` after a restart).
  startedAt: Date;
  restarts: BareGroundRestart[];
  fallbacks: StabilityFallback[];
  stepFallbacks: StepFallback[];
  // Runs that stopped on a failed computation, each with the span it covered.
  failedRuns: Array<{ run: PointRunResult; from: Date; to: Date }>;
}

// Recoveries allowed within one run, of all kinds together.
const MAX_RECOVERIES = 6;

// The calculation step of a run repeated after a failed computation. The
// template's 15 minutes can swing the surface temperature of deep snow past
// SNOWPACK's bounds in calm air or as snowfall starts.
const FALLBACK_STEP_MINUTES = 5;

// runPoint, made to finish when SNOWPACK's computation fails ("Temperature
// out of bound"), which it can on a melting centimetre or two of snow:
//
// 1. With less than thresholdCm of snow at the last hour before the failure,
//    that snow is dropped and the run restarts from bare ground there. A
//    column that thin carries nothing a rider could use.
// 2. On a deeper column, the same span is run again with a shorter
//    calculation step. A span with machine snow skips this: PSUM_TECH is an
//    amount per step, so more steps would make more snow.
// 3. If that fails too, the span is run again with ATMOSPHERIC_STABILITY =
//    NEUTRAL (SLF's operational setting), keeping the shorter step if it was
//    tried.
// 4. If that fails too: a run that saves state (`onDeepFailure:
//    'bare_ground'`) restarts from bare ground at the failure even so, so the
//    season's state always moves on and a later refresh is never stuck on the
//    same failing hours. A forecast (`'throw'`) throws ModelDivergedError, and
//    the refresh reports the point as not modelled.
//
// Every restart, fallback and failed run is returned (or attached to the
// thrown error) so the caller can record them.
export async function runPointResilient(
  deps: PointRunDeps,
  opts: Parameters<typeof runPoint>[1] & {
    startDepthCm: number;
    onDeepFailure: 'bare_ground' | 'throw';
  },
  thresholdCm = COLUMN_THRESHOLD_CM,
): Promise<ResilientRun> {
  const restarts: BareGroundRestart[] = [];
  const fallbacks: StabilityFallback[] = [];
  const stepFallbacks: StepFallback[] = [];
  const failedRuns: ResilientRun['failedRuns'] = [];
  const pieces: PointRunResult[] = [];
  let from = opts.from;
  let initialSno = opts.initialSno;
  let startDepthCm = opts.startDepthCm;
  let stability: 'NEUTRAL' | undefined = opts.stability;
  let stepMinutes: number | undefined;
  for (;;) {
    try {
      const run = await runPoint(deps, {
        ...opts,
        from,
        initialSno,
        ...(stability ? { stability } : {}),
        ...(stepMinutes ? { stepMinutes } : {}),
      });
      const joined = pieces.reduceRight((acc, p) => joinRuns(p, acc), run);
      return {
        ...joined,
        runId: run.runId,
        runDir: run.runDir,
        files: run.files,
        outputSnoPath: run.outputSnoPath,
        startedAt: from,
        restarts,
        fallbacks,
        stepFallbacks,
        failedRuns,
      };
    } catch (err) {
      if (!(err instanceof ModelDivergedError)) throw err;
      const giveUp = () => {
        err.startedAt = from;
        err.restarts = restarts;
        err.fallbacks = fallbacks;
        err.stepFallbacks = stepFallbacks;
        err.failedRuns = failedRuns;
        return err;
      };
      if (
        restarts.length + fallbacks.length + stepFallbacks.length >=
        MAX_RECOVERIES
      )
        throw giveUp();
      const r = divergenceRestart(
        err.failedAt,
        err.partial.met,
        from,
        startDepthCm,
      );
      const thin = r.snowDepthCm < thresholdCm;
      if (!thin && stability !== 'NEUTRAL') {
        // Same span, same start, more robust numerics.
        failedRuns.push({
          run: err.partial,
          from,
          to: err.failedAt ?? opts.to,
        });
        // Only the hours this span simulates: a forecast split in two gets the
        // whole window's machine-snow hours for both parts.
        const machineSnow = [...(opts.managed?.techHours ?? [])].some(
          (h) => h >= from.toISOString() && h <= opts.to.toISOString(),
        );
        if (!stepMinutes && !machineSnow) {
          stepMinutes = FALLBACK_STEP_MINUTES;
          stepFallbacks.push({
            from: from.toISOString(),
            to: opts.to.toISOString(),
            stepMinutes,
            message: err.line,
          });
          continue;
        }
        fallbacks.push({
          from: from.toISOString(),
          to: opts.to.toISOString(),
          stability: 'NEUTRAL',
          message: err.line,
        });
        stability = 'NEUTRAL';
        continue;
      }
      if (!thin && opts.onDeepFailure === 'throw') throw giveUp();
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
