import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ManagedPoint } from '../contract/v1.ts';
import { withClient } from '../db.ts';
import {
  BASE_DEPTH_ESTABLISHED_CM,
  BASE_DEPTH_WINDOW_DAYS,
  baseDepthChange,
  baseEstablished,
  type BaseDepthReference,
  nextBaseDepthReference,
  chainHash,
  chainSeed,
  chooseHoursToAdd,
  chooseHoursToRemove,
  dayIso,
  groomingForDay,
  baseDepthWeatherError,
  inSnowmakingSeason,
  snowmakingSeasonAt,
  type SnowmakingSeason,
  observedTechHours,
  assumedTechHours,
  precipitatingHours,
  sightedHours,
  SNOWMAKING_LOOKBACK_DAYS,
  snowmakingHours,
  TECH_CM_PER_HOUR_GUESS,
  TECH_MM_PER_STEP,
  techHoursForDay,
  appliesToPoint,
  type DayPlan,
} from '../observations/plan.ts';
import type { StoredObservation } from '../observations/store.ts';
import type { ModelPoint, Resort } from '../resorts/registry.ts';
import { addDays, startOfUtcDay } from '../season.ts';
import type { PointRunResult } from '../snowpack/point-run.ts';
import type { HourlyWeather } from '../weather/open-meteo.ts';

// The managed chain: a point's snowpack advanced one UTC day at a time, each
// day's SNOWPACK run given that day's grooming and machine snow. It starts
// from the season's spin-up state and saves a state at every day boundary.
//
// Each saved state carries a hash of every managed input up to its time. To
// reach a day, the chain reuses the newest saved state whose hash matches the
// inputs as they stand now and runs forward from there. An amended
// observation changes the hash from its day on, so those days run again and
// nothing has to be invalidated by hand.

const DAY_MS = 86_400_000;
// Trial runs allowed when sizing the machine snow that answers one reading.
const MAX_TRIALS = 4;
// A trial within this of the wanted change is good enough.
const TRIAL_TOLERANCE_CM = 2;

export interface Checkpoint {
  id: string;
  // On the managed chain's starting state only: the reported base depth it
  // was seeded from (InitializeRequest baseDepthCm).
  seededFromCm?: number;
  // With it: the depth of natural snow under the seed's machine snow.
  seededOnCm?: number;
  // On a seed built for a reset reading: the reading it answers.
  resetFrom?: { observationKey: string; reportedCm: number };
  lineageId: string;
  validTime: Date;
  snoPath: string;
  snowDepthCm: number;
  // When the column last melted out, carried from state to state while the
  // depth stays below the column threshold (src/snowpack/column.ts).
  meltedOutAt: Date | null;
}

// What the chain needs from the model that owns it.
export interface ManagedHost {
  // The spin-up state the lineage starts from.
  startCheckpoint(point: ModelPoint): Promise<Checkpoint | undefined>;
  // One day's SNOWPACK run from a saved state.
  runDay(
    point: ModelPoint,
    from: Date,
    initialSno: string,
    plan: DayPlan,
    startDepthCm: number,
  ): Promise<PointRunResult>;
  // Saves the state a day's run ended in.
  saveManaged(
    point: ModelPoint,
    from: Date,
    to: Date,
    run: PointRunResult,
    input: Checkpoint,
    inputsHash: string,
  ): Promise<Checkpoint>;
  weather(point: ModelPoint, from: Date, to: Date): Promise<HourlyWeather[]>;
  // A seed of `depthCm` at `at` for a reset reading, built once per reading
  // revision and compare time (a same-day reset is compared at the refresh's
  // target, then at the end of its day) and saved in the lineage of
  // `lineageStart`. Null when SNOWPACK
  // diverges on it.
  resetCheckpoint(
    point: ModelPoint,
    at: Date,
    reading: { id: string; key: string; depthCm: number },
    lineageStart: Checkpoint,
  ): Promise<Checkpoint | null>;
}

interface Resolution {
  observationKey: string;
  comparedAt: string;
  reportedCm: number;
  modelledBeforeCm: number;
  modelledAfterCm: number;
  addHours: string[];
  removeHours: string[];
  residualCm: number;
  changeCm: number | null;
  readAs: ManagedPoint['baseDepth'][number]['readAs'];
  readAsReason: ManagedPoint['baseDepth'][number]['readAsReason'];
  note: string | null;
}

type WeatherErrorReason = NonNullable<Resolution['readAsReason']>;

export interface ManagedOutcome {
  checkpoint: Checkpoint;
  applied: Omit<ManagedPoint, 'naturalSnowDepthCm' | 'forecast' | 'column'>;
  // What a snowmaking prediction needs: the hours cold enough to make snow
  // up to the target, and the machine-snow hours the chain ended up with.
  coldHours: Map<string, number>;
  machineSnowHours: Set<string>;
}

// When a base-depth reading is compared with the chain: at the end of the UTC
// day it was reported in, or at the target when that day is not over yet. Its
// machine snow goes on the days before that.
export function compareAtFor(validFrom: Date, target: Date): Date {
  const end = ceilUtcDay(validFrom);
  return end > target ? target : end;
}

// Why a reported base-depth reading from the chain's start (`t0`) up to the
// end of the target's UTC day can't be answered by a refresh that brings the
// chain to `target`, or null when it can.
// - 'at_chain_start': the reading is at `t0` itself, the spin-up state, so no
//   refresh can answer it. Only a season initialized with an earlier asOf can.
// - 'no_days_before': the reading would be compared at `t0` because the
//   target is still the chain's first day. The first refresh whose target is a
//   later UTC day answers it.
export type UnappliedReason = 'at_chain_start' | 'no_days_before';
export function unappliedReason(
  validFrom: Date,
  t0: Date,
  target: Date,
): UnappliedReason | null {
  if (validFrom.getTime() === t0.getTime()) return 'at_chain_start';
  return compareAtFor(validFrom, target) <= t0 ? 'no_days_before' : null;
}

function ceilUtcDay(d: Date): Date {
  const start = startOfUtcDay(d);
  return start.getTime() === d.getTime() ? start : addDays(start, 1);
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export async function advanceManaged(
  host: ManagedHost,
  opts: {
    resort: Resort;
    point: ModelPoint;
    lineageId: string;
    target: Date;
    observations: StoredObservation[];
    groomingDefault: 'none' | 'nightly';
    snowmakingSeason?: SnowmakingSeason;
  },
): Promise<ManagedOutcome | undefined> {
  const { resort, point, lineageId, target, observations } = opts;
  const lineageStart = await host.startCheckpoint(point);
  if (!lineageStart) return undefined;
  const unapplied: ManagedOutcome['applied']['unappliedBaseDepth'] = [];

  // A reading marked `reset` restarts the chain from a seed of its depth at
  // its compare time. Only the latest one that can be modelled matters: what
  // came before it no longer reaches the target.
  const isReset = (o: StoredObservation) =>
    o.kind === 'base_depth' &&
    o.payload.kind === 'base_depth' &&
    o.payload.reset === true;
  const resets = observations
    .filter(
      (o) =>
        isReset(o) &&
        o.status === 'reported' &&
        o.payload.kind === 'base_depth' &&
        o.payload.depthCm !== undefined &&
        o.validFrom >= lineageStart.validTime &&
        o.validFrom.getTime() < target.getTime() + DAY_MS &&
        appliesToPoint(resort, point, o.payload),
    )
    .map((o) => ({ obs: o, at: compareAtFor(o.validFrom, target) }))
    .sort(
      (a, b) =>
        b.at.getTime() - a.at.getTime() ||
        b.obs.validFrom.getTime() - a.obs.validFrom.getTime(),
    );
  let start = lineageStart;
  let reset: ManagedOutcome['applied']['reset'] = null;
  let resetReading: StoredObservation | null = null;
  for (const r of resets) {
    const depthCm = (r.obs.payload as { depthCm: number }).depthCm;
    const seeded = await host.resetCheckpoint(
      point,
      r.at,
      { id: r.obs.id, key: r.obs.key, depthCm },
      lineageStart,
    );
    if (!seeded) {
      unapplied.push({
        observationKey: r.obs.key,
        validFrom: r.obs.validFrom.toISOString(),
        reason: 'reset_not_modelled',
      });
      continue;
    }
    start = seeded;
    resetReading = r.obs;
    reset = {
      observationKey: r.obs.key,
      at: r.at.toISOString(),
      reportedCm: depthCm,
      depthCm: round1(seeded.snowDepthCm),
    };
    break;
  }
  const t0 = start.validTime;
  const days = Math.max(
    0,
    Math.round((target.getTime() - t0.getTime()) / DAY_MS),
  );
  const dayStart = (i: number) => new Date(t0.getTime() + i * DAY_MS);

  const weather = days > 0 ? await host.weather(point, t0, target) : [];
  const cold = snowmakingHours(weather);
  const season = snowmakingSeasonAt(opts.snowmakingSeason, point.id);
  const tz = resort.location.timezone;
  // Base depth adds machine snow only in cold hours inside the season.
  const seasonCold = new Map(
    [...cold].filter(([iso]) => inSnowmakingSeason(iso, season, tz)),
  );
  // At a point the resort makes no snow at, guns seen somewhere on the
  // mountain say nothing about it; a sighting placed at this point still counts.
  const excluded = season === 'none' && opts.snowmakingSeason !== 'none';
  const sightings = excluded
    ? observations.filter(
        (o) =>
          o.kind !== 'snowmaking' ||
          o.payload.elevationM !== undefined ||
          (o.payload.location !== undefined && o.payload.location !== 'resort'),
      )
    : observations;
  const sighted = sightedHours(resort, point, sightings);
  const observedTech = observedTechHours(resort, point, sightings, cold);
  // Every machine-snow hour currently planned. Resolutions add to and take
  // from it as readings are worked through.
  const tech = new Set(observedTech);

  const planFor = (i: number, hours: Set<string>): DayPlan => ({
    day: dayStart(i).toISOString(),
    grooming: groomingForDay(
      resort,
      point,
      dayStart(i),
      observations,
      opts.groomingDefault,
    ),
    techHours: techHoursForDay(dayStart(i), hours),
  });

  // Saved managed states for this point, by valid time and inputs hash.
  const saved = new Map<string, Checkpoint>();
  await withClient(async (c) => {
    const { rows } = await c.query<{
      id: string;
      valid_time: Date;
      sno_path: string;
      snow_depth_cm: number;
      inputs_hash: string;
      melted_out_at: Date | null;
    }>(
      `SELECT id, valid_time, sno_path, snow_depth_cm, inputs_hash, melted_out_at FROM state_checkpoints
       WHERE lineage_id = $1 AND point_id = $2 AND scenario = 'managed'
         AND valid_time > $3 AND valid_time <= $4`,
      [lineageId, point.id, t0, target],
    );
    for (const r of rows) {
      saved.set(`${r.valid_time.toISOString()}|${r.inputs_hash}`, {
        id: r.id,
        lineageId,
        validTime: r.valid_time,
        snoPath: r.sno_path,
        snowDepthCm: r.snow_depth_cm,
        meltedOutAt: r.melted_out_at,
      });
    }
  });

  // The state at the end of day `through` (exclusive index: 0 is t0 itself)
  // under the given machine-snow hours, running whatever days are missing.
  const stateAt = async (
    dayCount: number,
    hours: Set<string>,
  ): Promise<{ checkpoint: Checkpoint; hash: string }> => {
    const plans: DayPlan[] = [];
    const hashes: string[] = [];
    let h = chainSeed(start.id);
    for (let i = 0; i < dayCount; i++) {
      const plan = planFor(i, hours);
      h = chainHash(h, plan);
      plans.push(plan);
      hashes.push(h);
    }
    let from = 0;
    let checkpoint = start;
    for (let i = dayCount - 1; i >= 0; i--) {
      const hit = saved.get(`${dayStart(i + 1).toISOString()}|${hashes[i]}`);
      if (hit) {
        from = i + 1;
        checkpoint = hit;
        break;
      }
    }
    for (let i = from; i < dayCount; i++) {
      const run = await host.runDay(
        point,
        dayStart(i),
        await readFile(checkpoint.snoPath, 'utf8'),
        plans[i]!,
        checkpoint.snowDepthCm,
      );
      checkpoint = await host.saveManaged(
        point,
        dayStart(i),
        dayStart(i + 1),
        run,
        checkpoint,
        hashes[i]!,
      );
      saved.set(`${dayStart(i + 1).toISOString()}|${hashes[i]}`, checkpoint);
    }
    return {
      checkpoint,
      hash: dayCount ? hashes[dayCount - 1]! : chainSeed(start.id),
    };
  };

  // Base-depth readings for this point from the chain's start to the end of
  // the target's UTC day. Those this refresh can't answer are reported, never
  // dropped silently. Reset readings were handled above.
  const readings: { obs: StoredObservation; compareAt: Date }[] = [];
  for (const o of observations) {
    if (
      o.kind !== 'base_depth' ||
      o.status !== 'reported' ||
      o.payload.kind !== 'base_depth' ||
      o.payload.depthCm === undefined ||
      isReset(o) ||
      // Before the reset that applies: it no longer reaches the target.
      (resetReading && o.validFrom < resetReading.validFrom) ||
      o.validFrom.getTime() >= target.getTime() + DAY_MS ||
      !appliesToPoint(resort, point, o.payload)
    )
      continue;
    // After the reset but on its UTC day (due to be compared when the reset
    // is): the reset wins its day, and the reading says so on every refresh,
    // never answered on one and dropped on the next. A reset at midnight
    // exactly is compared then, so later readings that day still have a day
    // before them and are answered as usual.
    if (
      resetReading &&
      ceilUtcDay(o.validFrom) <= ceilUtcDay(resetReading.validFrom)
    ) {
      unapplied.push({
        observationKey: o.key,
        validFrom: o.validFrom.toISOString(),
        reason: 'superseded_by_reset',
      });
      continue;
    }
    if (o.validFrom < t0) continue;
    const reason = unappliedReason(o.validFrom, t0, target);
    if (reason)
      unapplied.push({
        observationKey: o.key,
        validFrom: o.validFrom.toISOString(),
        reason,
      });
    else
      readings.push({ obs: o, compareAt: compareAtFor(o.validFrom, target) });
  }
  readings.sort(
    (a, b) =>
      a.compareAt.getTime() - b.compareAt.getTime() ||
      a.obs.validFrom.getTime() - b.obs.validFrom.getTime(),
  );

  const resolutions: Resolution[] = [];
  const fromBaseDepth = new Set<string>();
  // The reading each change is measured from (see nextBaseDepthReference):
  // the figure it reported and the gap it left once answered, and when it was
  // compared. A seed or reset is a reading of the depth it was built to, at
  // the chain's start; an unseeded chain has none until its first reading.
  const seededCm = start.resetFrom?.reportedCm ?? start.seededFromCm;
  let previous: BaseDepthReference | null =
    seededCm === undefined
      ? null
      : { reportedCm: seededCm, residualCm: seededCm - start.snowDepthCm };
  let previousCompare: Date | null = null;

  // Snowmaking the caller assumes, up to a day count, on every night the base
  // is short of what resorts build, judged as the forecast judges it
  // (establishedDepthCm). Each stretch goes in once the readings before it are
  // answered, so it starts from what they left.
  const assumedTech = new Set<string>();
  const precipitating = precipitatingHours(weather);
  let assumedDays = 0;
  let carry = 0;
  const assumeUpTo = async (dayCount: number) => {
    if (season === undefined || season === 'none' || !season.assumed) return;
    for (; assumedDays < dayCount; assumedDays++) {
      const assumed = assumedTechHours({
        resort,
        point,
        day: dayStart(assumedDays),
        observations: sightings,
        cold: seasonCold,
        precipitating,
        inUse: tech,
        carry,
      });
      carry = assumed.carry;
      if (!assumed.hours.length) continue;
      const { checkpoint } = await stateAt(assumedDays, tech);
      const baseCm = Math.max(
        checkpoint.snowDepthCm,
        latestReportedCm(resolutions, dayStart(assumedDays)),
      );
      if (baseCm >= BASE_DEPTH_ESTABLISHED_CM) continue;
      for (const h of assumed.hours) {
        assumedTech.add(h);
        tech.add(h);
      }
    }
  };

  for (const { obs, compareAt } of readings) {
    const reportedCm = (obs.payload as { depthCm: number }).depthCm;
    const dayCount = Math.round((compareAt.getTime() - t0.getTime()) / DAY_MS);
    const window = {
      from: new Date(
        Math.max(
          t0.getTime(),
          previousCompare?.getTime() ?? 0,
          compareAt.getTime() - BASE_DEPTH_WINDOW_DAYS * DAY_MS,
        ),
      ),
      to: compareAt,
    };
    // Snow is only added after the reading this one is measured from, which
    // has already been answered. Taking snow back may reach machine snow an earlier reading
    // asked for: a later, lower figure is the better evidence.
    const removalWindow = {
      from: new Date(
        Math.max(
          t0.getTime(),
          compareAt.getTime() - BASE_DEPTH_WINDOW_DAYS * DAY_MS,
        ),
      ),
      to: compareAt,
    };

    await assumeUpTo(dayCount);
    const before = await stateAt(dayCount, tech);
    // A rise reads as machine snow only when snowmaking is plausible on the
    // reading's own day (see baseDepthWeatherError), and not once the base is
    // established, unless guns were seen in the window.
    const established = baseEstablished(previous, sighted, window);
    const noMachineSnow =
      baseDepthWeatherError({
        readingAt: obs.validFrom,
        compareAt,
        season,
        timeZone: tz,
        weather,
      }) ?? (established ? 'base_established' : null);
    // Which hours are only assumed changes the answer, so they are part of it.
    const guessed = assumedTech.size
      ? `|${JSON.stringify([...assumedTech].sort())}`
      : '';
    const basisHash = createHash('sha256')
      .update(
        `${before.hash}|${obs.id}|${JSON.stringify(season ?? null)}|${noMachineSnow ?? ''}|${JSON.stringify(previous)}|${window.from.toISOString()}${guessed}`,
      )
      .digest('hex')
      .slice(0, 24);
    let resolution = await loadResolution(
      lineageId,
      point.id,
      obs.id,
      basisHash,
    );
    if (!resolution) {
      resolution = await resolveReading({
        obsKey: obs.key,
        reportedCm,
        compareAt,
        window,
        removalWindow,
        modelledBeforeCm: before.checkpoint.snowDepthCm,
        previous,
        tech,
        assumed: assumedTech,
        cold: seasonCold,
        noMachineSnow,
        sighted,
        depthWith: async (hours) =>
          (await stateAt(dayCount, hours)).checkpoint.snowDepthCm,
      });
      await saveResolution(
        lineageId,
        resort.id,
        point.id,
        obs.id,
        basisHash,
        resolution,
      );
    }
    for (const h of resolution.addHours) {
      tech.add(h);
      fromBaseDepth.add(h);
    }
    for (const h of resolution.removeHours) {
      tech.delete(h);
      assumedTech.delete(h);
    }
    resolutions.push(resolution);
    const next = nextBaseDepthReference(previous, {
      reportedCm,
      residualCm: resolution.residualCm,
      readAs: resolution.readAs,
    });
    if (next !== previous) previousCompare = compareAt;
    previous = next;
  }

  await assumeUpTo(days);
  const final = await stateAt(days, tech);

  const groomedNights: ManagedPoint['groomedNights'] = [];
  const technicalSnow: ManagedPoint['technicalSnow'] = [];
  for (let i = 0; i < days; i++) {
    const plan = planFor(i, tech);
    if (plan.grooming) {
      groomedNights.push({
        time: new Date(
          dayStart(i).getTime() + plan.grooming.hourUtc * 3_600_000,
        ).toISOString(),
        basis: plan.grooming.basis,
        observationKey: plan.grooming.observationKey,
        source: plan.grooming.source,
      });
    }
    const day = dayIso(dayStart(i));
    const hours = [...tech].filter((h) => h.startsWith(day));
    if (hours.length) {
      const basis = new Set<'observed' | 'base_depth' | 'assumed'>();
      for (const h of hours)
        basis.add(
          fromBaseDepth.has(h)
            ? 'base_depth'
            : assumedTech.has(h)
              ? 'assumed'
              : 'observed',
        );
      technicalSnow.push({
        day,
        hours: hours.length,
        basis: [...basis].sort(),
      });
    }
  }

  return {
    checkpoint: final.checkpoint,
    coldHours: cold,
    machineSnowHours: tech,
    applied: {
      appliedFrom: t0.toISOString(),
      seed: seedReport(lineageStart),
      reset,
      groomedNights,
      technicalSnow,
      baseDepth: resolutions.map((r) => ({
        observationKey: r.observationKey,
        comparedAt: r.comparedAt,
        reportedCm: r.reportedCm,
        modelledBeforeCm: r.modelledBeforeCm,
        modelledAfterCm: r.modelledAfterCm,
        addedHours: r.addHours.length,
        removedHours: r.removeHours.length,
        residualCm: r.residualCm,
        changeCm: r.changeCm ?? null,
        readAs: r.readAs,
        readAsReason: r.readAsReason,
        note: r.note,
      })),
      unappliedBaseDepth: unapplied,
    },
  };
}

// Works out the machine snow that answers one base-depth reading. What the
// report changed by since the previous reading, beyond what the model changed
// by, is read as machine snow the model has not accounted for, or has
// over-counted (see baseDepthChange). Whole hours of machine snow are added
// or removed in the window before the reading; the run is repeated with a
// better count until the depth lands close to the aim. Whatever is left is
// reported, never forced in.
export async function resolveReading(a: {
  obsKey: string;
  reportedCm: number;
  compareAt: Date;
  window: { from: Date; to: Date };
  removalWindow: { from: Date; to: Date };
  modelledBeforeCm: number;
  // The reading this one is measured from, or null on an unseeded chain's
  // first.
  previous: BaseDepthReference | null;
  tech: Set<string>;
  // The machine-snow hours in `tech` that are only assumed.
  assumed: Set<string>;
  cold: Map<string, number>;
  sighted: Set<string>;
  // Set when a rise must not be read as machine snow.
  noMachineSnow: WeatherErrorReason | null;
  depthWith: (hours: Set<string>) => Promise<number>;
}): Promise<Resolution> {
  const gap = a.reportedCm - a.modelledBeforeCm;
  const change = baseDepthChange(a.reportedCm, a.modelledBeforeCm, a.previous);
  const base: Resolution = {
    observationKey: a.obsKey,
    comparedAt: a.compareAt.toISOString(),
    reportedCm: a.reportedCm,
    modelledBeforeCm: round1(a.modelledBeforeCm),
    modelledAfterCm: round1(a.modelledBeforeCm),
    addHours: [],
    removeHours: [],
    residualCm: round1(gap),
    changeCm: change.changeCm === null ? null : round1(change.changeCm),
    readAs: 'within_tolerance',
    readAsReason: null,
    note: null,
  };
  // Snow assumed since the reading this one is measured from is only a guess,
  // so a report the model has outgrown takes it back even without falling.
  const outgrown =
    (change.action === 'remove' ||
      (change.action === 'none' && change.reason === 'report_did_not_fall')) &&
    chooseHoursToRemove(1, a.window, a.assumed).length > 0;
  if (change.action === 'none' && !outgrown)
    return change.reason === 'within_tolerance'
      ? base
      : {
          ...base,
          readAs: 'weather_error',
          readAsReason: change.reason,
          note: WEATHER_ERROR_NOTES[change.reason],
        };

  if (change.action === 'add') {
    if (a.noMachineSnow)
      return {
        ...base,
        readAs: 'weather_error',
        readAsReason: a.noMachineSnow,
        note: WEATHER_ERROR_NOTES[a.noMachineSnow],
      };
    const added = await fitHours({
      wantCm: change.wantCm,
      fromCm: a.modelledBeforeCm,
      choose: (n) => chooseHoursToAdd(n, a.window, a.cold, a.sighted, a.tech),
      depthWith: (hours) => a.depthWith(new Set([...a.tech, ...hours])),
    });
    if (!added.hours.length)
      return {
        ...base,
        readAs: 'weather_error',
        readAsReason: 'no_cold_hours',
        note: [...a.cold.keys()].some((h) => {
          const t = Date.parse(h);
          return t >= a.window.from.getTime() && t < a.window.to.getTime();
        })
          ? 'every hour cold enough to make snow in the window already has machine snow, or its day is full'
          : WEATHER_ERROR_NOTES.no_cold_hours,
      };
    return {
      ...base,
      readAs: 'machine_snow',
      modelledAfterCm: round1(added.depthCm),
      addHours: added.hours,
      residualCm: round1(a.reportedCm - added.depthCm),
      note: added.ranOut ? 'ran out of hours cold enough to make snow' : null,
    };
  }

  const without = (hours: Iterable<string>) => {
    const left = new Set(a.tech);
    for (const h of hours) left.delete(h);
    return left;
  };
  // Assumed hours go first, as far as the model outgrew the report.
  let taken: FittedHours = {
    hours: [],
    depthCm: a.modelledBeforeCm,
    ranOut: false,
  };
  if (outgrown)
    taken = await fitHours({
      wantCm: change.changeCm!,
      fromCm: a.modelledBeforeCm,
      choose: (n) => chooseHoursToRemove(n, a.window, a.assumed),
      depthWith: (hours) => a.depthWith(without(hours)),
    });
  // Then any machine snow, only as far as the report itself fell.
  if (change.action === 'remove') {
    const stillCm = change.wantCm - (a.modelledBeforeCm - taken.depthCm);
    if (!outgrown || stillCm > TRIAL_TOLERANCE_CM) {
      const left = without(taken.hours);
      const more = await fitHours({
        wantCm: -stillCm,
        fromCm: taken.depthCm,
        choose: (n) => chooseHoursToRemove(n, a.removalWindow, left),
        depthWith: (hours) => a.depthWith(without([...taken.hours, ...hours])),
      });
      taken = {
        hours: [...taken.hours, ...more.hours].sort(),
        depthCm: more.depthCm,
        ranOut: more.ranOut,
      };
    } else taken.ranOut = false;
  }
  if (!taken.hours.length)
    return {
      ...base,
      readAs: 'weather_error',
      readAsReason: 'no_machine_snow_to_take_back',
      note: WEATHER_ERROR_NOTES.no_machine_snow_to_take_back,
    };
  return {
    ...base,
    readAs: 'machine_snow',
    modelledAfterCm: round1(taken.depthCm),
    removeHours: taken.hours,
    residualCm: round1(a.reportedCm - taken.depthCm),
    note: taken.ranOut ? 'ran out of machine snow to take back' : null,
  };
}

interface FittedHours {
  hours: string[];
  depthCm: number;
  // Fewer hours were left to choose than the last try asked for.
  ranOut: boolean;
}

// The hours that move the depth from `fromCm` by `wantCm` (negative to take
// snow back): the run is repeated with a better count until it lands close.
async function fitHours(a: {
  wantCm: number;
  fromCm: number;
  choose: (count: number) => string[];
  depthWith: (hours: string[]) => Promise<number>;
}): Promise<FittedHours> {
  let count = Math.max(
    1,
    Math.round(Math.abs(a.wantCm) / TECH_CM_PER_HOUR_GUESS),
  );
  let best: FittedHours | null = null;
  let ranOut = false;
  const tried = new Set<number>();
  for (let trial = 0; trial < MAX_TRIALS && !tried.has(count); trial++) {
    tried.add(count);
    const hours = a.choose(count);
    ranOut = hours.length < count;
    if (!hours.length) break;
    const depthCm = await a.depthWith(hours);
    const achieved = depthCm - a.fromCm;
    if (
      !best ||
      Math.abs(a.wantCm - achieved) <
        Math.abs(a.wantCm - (best.depthCm - a.fromCm))
    )
      best = { hours, depthCm, ranOut: false };
    if (ranOut || Math.abs(a.wantCm - achieved) <= TRIAL_TOLERANCE_CM) break;
    count =
      achieved !== 0 && Math.sign(achieved) === Math.sign(a.wantCm)
        ? Math.max(1, Math.round((count * a.wantCm) / achieved))
        : count * 2;
  }
  return { ...(best ?? { hours: [], depthCm: a.fromCm }), ranOut };
}

const WEATHER_ERROR_NOTES: Record<WeatherErrorReason, string> = {
  no_snowmaking:
    'the resort makes no snow, so the gap is left as a weather error',
  outside_snowmaking_season:
    "outside the resort's snowmaking season, so the gap is left as a weather error",
  after_storm:
    'a storm just before the reading may have been under-called, so the gap is left as a weather error',
  no_cold_hours: 'no hours cold enough to make snow in the window',
  no_earlier_reading:
    'the first reading on a chain not seeded from a base depth only sets the gap later readings are measured from',
  report_did_not_rise:
    'the report did not rise by more than the tolerance, so a model that settled or melted below it is not machine snow',
  report_did_not_fall:
    'the report did not fall by more than the tolerance, so a model that rose above it keeps its machine snow',
  base_established:
    'the base was already established, so a rise with no guns seen is left as a weather error',
  no_machine_snow_to_take_back: 'no machine snow in the window to take back',
};

async function loadResolution(
  lineageId: string,
  pointId: string,
  observationId: string,
  basisHash: string,
): Promise<Resolution | undefined> {
  return withClient(async (c) => {
    const { rows } = await c.query<{ resolution: Resolution }>(
      `SELECT resolution FROM base_depth_resolutions
       WHERE lineage_id = $1 AND point_id = $2 AND observation_id = $3 AND basis_hash = $4`,
      [lineageId, pointId, observationId, basisHash],
    );
    return rows[0]?.resolution;
  });
}

async function saveResolution(
  lineageId: string,
  resortId: string,
  pointId: string,
  observationId: string,
  basisHash: string,
  resolution: Resolution,
): Promise<void> {
  await withClient((c) =>
    c.query(
      `INSERT INTO base_depth_resolutions
         (id, lineage_id, resort_id, point_id, observation_id, basis_hash, resolution)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT ON CONSTRAINT base_depth_resolutions_unique DO NOTHING`,
      [
        randomUUID(),
        lineageId,
        resortId,
        pointId,
        observationId,
        basisHash,
        JSON.stringify(resolution),
      ],
    ),
  );
}

export { TECH_MM_PER_STEP };

// How deep a point's base is at `target`, for the established-base rule of
// predictSnowmaking: the deeper of the managed depth and the latest reported
// base depth in the snowmaking lookback. An unseeded chain can sit far below
// the resort's figure, so the report counts too.
export function establishedDepthCm(
  outcome: ManagedOutcome,
  target: Date,
): number {
  return Math.max(
    outcome.checkpoint.snowDepthCm,
    latestReportedCm(outcome.applied.baseDepth, target),
  );
}

// The latest answered reading's figure in the snowmaking lookback before
// `at`, or 0 without one. `answered` is in the order they were compared.
function latestReportedCm(
  answered: { comparedAt: string; reportedCm: number }[],
  at: Date,
): number {
  const from = at.getTime() - SNOWMAKING_LOOKBACK_DAYS * DAY_MS;
  const latest = answered.at(-1);
  return latest && Date.parse(latest.comparedAt) >= from
    ? latest.reportedCm
    : 0;
}

// `managed.seed`: what the managed chain was seeded from, or null when it
// starts from the natural spin-up.
export function seedReport(
  start: Checkpoint,
): { reportedCm: number; depthCm: number; naturalCm: number } | null {
  return start.seededFromCm !== undefined
    ? {
        reportedCm: start.seededFromCm,
        depthCm: round1(start.snowDepthCm),
        naturalCm: round1(start.seededOnCm ?? 0),
      }
    : null;
}
