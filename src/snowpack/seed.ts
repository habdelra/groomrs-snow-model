import type { ModelPoint, Resort } from '../resorts/registry.ts';
import { addHours } from '../season.ts';
import {
  TECH_CM_PER_HOUR_GUESS,
  TECH_MM_PER_STEP,
} from '../observations/plan.ts';
import type {
  HourlyWeather,
  OpenMeteoClient,
  WeatherSeries,
} from '../weather/open-meteo.ts';
import { bareGroundSno, smetTime } from './config.ts';
import {
  ModelDivergedError,
  runPoint,
  type PointRunDeps,
  type PointRunResult,
} from './point-run.ts';

// A seeded start for the managed chain: a resort onboarded in season says how
// deep its base is now, and the managed chain should start from that depth,
// not from whatever the weather before onboarding would have built.
//
// The seed is made by SNOWPACK itself, so its layers are ones SNOWPACK can
// carry on: machine snow made over a stretch of steady, calm, overcast cold
// that ends at the seed time, with whole hours of PSUM_TECH at the start and
// a day to settle after. The weather is synthetic on purpose. Hours are
// searched until the depth at the seed time is as close to the reported depth
// as whole hours allow (about 3 cm an hour).
//
// Most of a reported base is usually natural snow, so the machine snow goes
// on top of the natural spin-up (`under`): its state is moved back to the
// start of the synthetic stretch and carried through it, so at the seed time
// its layers are natural snow a day or two older than the spin-up left them,
// settled a little in the cold. A reset reading replaces the snowpack, so it
// builds from bare ground.

export const SEED_AIR_TEMP_C = -8;
const SEED_RH_PCT = 80;
const SEED_WIND_MS = 1;
const SEED_CLOUD_PCT = 100;
// Hours after the last machine-snow hour, so the seed has settled like a day-old base.
export const SEED_SETTLE_HOURS = 24;
// The search stops once the depth is this close to the report.
export const SEED_TOLERANCE_CM = 1.5;
const SEED_MAX_TRIALS = 6;

export interface Seed {
  run: PointRunResult;
  // Machine-snow hours the seed used, and the depth it reached at `at`.
  techHours: number;
  depthCm: number;
  reportedCm: number;
  // Depth of the natural snowpack the machine snow went on (0: bare ground).
  naturalCm: number;
}

// A natural state the seed builds on: the spin-up's .sno at the seed time.
export interface SeedBase {
  sno: string;
  depthCm: number;
}

// The same .sno state `hours` earlier: its ProfileDate and every layer's
// deposition time move by the same amount, so layer ages at the new
// ProfileDate are unchanged.
export function shiftSno(sno: string, hours: number): string {
  const shift = (stamp: string) =>
    smetTime(addHours(new Date(`${stamp}Z`), hours)) + stamp.slice(16);
  const [head, data = ''] = sno.split(/(?<=\[DATA\]\n)/);
  return (
    head!.replace(
      /^(ProfileDate\s*=\s*)(\S+)/m,
      (_, k: string, v: string) => k + shift(v),
    ) +
    data.replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)/gm, (v) =>
      shift(v),
    )
  );
}

// Steady synthetic weather on every hour from `from` to `to` inclusive.
export function seedWeather(from: Date, to: Date): HourlyWeather[] {
  const hours: HourlyWeather[] = [];
  for (let t = from.getTime(); t <= to.getTime(); t += 3_600_000) {
    hours.push({
      time: new Date(t).toISOString(),
      airTempC: SEED_AIR_TEMP_C,
      relativeHumidityPct: SEED_RH_PCT,
      windSpeedMs: SEED_WIND_MS,
      windDirectionDeg: 0,
      shortwaveWm2: 0,
      precipitationMm: 0,
      rainMm: 0,
      snowfallCm: 0,
      cloudCoverPct: SEED_CLOUD_PCT,
      surfacePressureHpa: null,
    });
  }
  return hours;
}

// The most machine-snow hours a seed of this depth may use: room for twice
// the first guess, so the search is never cut short by the window.
export function seedMaxHours(depthCm: number): number {
  return Math.max(2, Math.ceil((2 * depthCm) / TECH_CM_PER_HOUR_GUESS));
}

export async function buildSeed(
  deps: PointRunDeps,
  opts: {
    resort: Resort;
    point: ModelPoint;
    at: Date;
    depthCm: number;
    under?: SeedBase;
  },
): Promise<Seed> {
  const { resort, point, at, depthCm, under } = opts;
  const naturalCm = under?.depthCm ?? 0;
  const gapCm = depthCm - naturalCm;
  const maxHours = seedMaxHours(gapCm);
  const from = addHours(at, -(maxHours + SEED_SETTLE_HOURS));
  const initialSno = under
    ? shiftSno(under.sno, -(maxHours + SEED_SETTLE_HOURS))
    : bareGroundSno(resort, point, from);
  // Recorded with the seed's run like any weather: its model reads `seed`,
  // and it was "retrieved" when the seed was built.
  const builtAt = new Date().toISOString();
  const openMeteo = {
    hourly: async (
      _r: Resort,
      _p: ModelPoint,
      f: Date,
      t: Date,
    ): Promise<WeatherSeries> => ({
      provider: 'open-meteo',
      model: 'seed',
      hours: seedWeather(f, t),
      sources: [],
      retrievedAt: builtAt,
    }),
  } as unknown as OpenMeteoClient;
  const seedDeps: PointRunDeps = { ...deps, openMeteo };

  const runWith = async (count: number): Promise<PointRunResult> => {
    const techHours = new Set<string>();
    // A SMET row's PSUM_TECH falls in the hour ending at its time, so the
    // last machine-snow row is SEED_SETTLE_HOURS before `at`: every trial
    // settles for exactly that long.
    const start = addHours(at, -(SEED_SETTLE_HOURS + count - 1));
    for (let i = 0; i < count; i++)
      techHours.add(addHours(start, i).toISOString());
    const run = (stability?: 'NEUTRAL') =>
      runPoint(seedDeps, {
        resort,
        point,
        from,
        to: at,
        initialSno,
        profileIntervalHours: null,
        ...(stability ? { stability } : {}),
        managed: {
          groomingHourUtc: null,
          techHours,
          techMmPerStep: TECH_MM_PER_STEP,
        },
      });
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof ModelDivergedError)) throw err;
      try {
        return await run('NEUTRAL');
      } catch (err2) {
        if (err2 instanceof ModelDivergedError) err2.startedAt = from;
        throw err2;
      }
    }
  };

  let count = Math.min(
    maxHours,
    Math.max(1, Math.round(gapCm / TECH_CM_PER_HOUR_GUESS)),
  );
  const tried = new Set<number>();
  let best: Seed | null = null;
  for (let trial = 0; trial < SEED_MAX_TRIALS && !tried.has(count); trial++) {
    tried.add(count);
    const run = await runWith(count);
    const reached = run.met.at(-1)?.snowDepthCm ?? 0;
    if (!best || Math.abs(reached - depthCm) < Math.abs(best.depthCm - depthCm))
      best = {
        run,
        techHours: count,
        depthCm: reached,
        reportedCm: depthCm,
        naturalCm,
      };
    if (Math.abs(reached - depthCm) <= SEED_TOLERANCE_CM) break;
    const made = reached - naturalCm;
    const perHour = made > 0 ? made / count : TECH_CM_PER_HOUR_GUESS;
    count = Math.min(
      maxHours,
      Math.max(1, count + Math.round((depthCm - reached) / perHour)),
    );
  }
  return best!;
}
