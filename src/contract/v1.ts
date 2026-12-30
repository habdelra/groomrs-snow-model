import { z } from 'zod';
import { ResortConfigSchema } from '../resorts/registry.ts';

// Version 1 of the HTTP contract Boxel's pipeline consumes. Every numeric
// field is metric and names its unit; times are ISO-8601 UTC. Additive
// changes keep v1; a rename, removal or unit change means v2.
export const SCHEMA_VERSION = 'groomrs-snow-model/v1';

const isoTime = z.string().datetime();
const n = (unit: string) => z.number().nullable().describe(unit);

// A day of the year, MM-DD. 29 February is allowed; it matches only in a leap year.
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const monthDay = z
  .string()
  .regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
  .refine(
    (md) => Number(md.slice(3)) <= MONTH_DAYS[Number(md.slice(0, 2)) - 1]!,
    'not a day of the year',
  );

const SnowmakingSeasonSchema = z.union([
  z.literal('none'),
  z.object({
    from: monthDay,
    to: monthDay,
    points: z
      .array(z.enum(['base', 'mid', 'summit']))
      .min(1)
      .optional(),
    // The resort is known to make snow hard whenever the weather allows:
    // assume it, seen or not.
    assumed: z.boolean().optional(),
  }),
]);

export const InitializeRequest = z.object({
  idempotencyKey: z.string().min(1).max(200),
  // State is built through the start of asOf's UTC day. Defaults to now.
  asOf: isoTime.optional(),
  // Overrides the resort's spin-up length (days before typical opening).
  spinupDays: z.number().int().min(1).max(365).optional(),
  // The resort's reported base depth at asOf, for a resort onboarded in
  // season. At each point it applies to and the resort makes snow at, the
  // managed chain then starts from the natural spin-up with machine snow on
  // top, as much as brings it to this depth. Where the natural snowpack
  // already reaches it, or the point has no snowmaking, the chain starts
  // from the natural spin-up alone.
  baseDepthCm: z.number().positive().max(1000).optional(),
  // Where the resort measured baseDepthCm, as on a base-depth observation: a
  // named location or an elevation picks the nearest point, and with neither
  // (or 'resort') the depth stands for every point. Only those points are
  // seeded.
  baseDepthLocation: z.enum(['base', 'mid', 'summit', 'resort']).optional(),
  baseDepthElevationM: z.number().optional().describe('m'),
  // Where the resort makes snow, as on a refresh. A seeded point the resort
  // makes no snow at keeps its natural spin-up.
  snowmakingSeason: SnowmakingSeasonSchema.optional(),
});
export type InitializeRequest = z.infer<typeof InitializeRequest>;

// The longest refresh window: the weather forecast's reach, 14 days from the
// start of the current UTC day (FORECAST_REACH_DAYS in weather/open-meteo.ts).
// asOf is never in the future, so a window this long never ends past it.
export const MAX_HORIZON_HOURS = 14 * 24;

export const RefreshRequest = z.object({
  idempotencyKey: z.string().min(1).max(200),
  asOf: isoTime.optional(),
  horizonHours: z.number().int().min(1).max(MAX_HORIZON_HOURS).default(168),
  // 'managed' applies stored grooming, snowmaking and base-depth observations.
  // Left out, it is 'managed' when the resort has observations for the season,
  // its lineage was initialized with `baseDepthCm`, or `snowmakingSeason` has
  // `assumed` set, and 'natural' otherwise.
  scenario: z.enum(['natural', 'managed']).optional(),
  // What to assume on a night with no grooming observation: nothing, or the
  // resort's usual overnight pass. The caller knows the resort's habit.
  groomingDefault: z.enum(['none', 'nightly']).optional(),
  // 'predicted' adds the machine snow the resort is likely to make over the
  // forecast, from how much of the recent cold it used (managed runs only).
  // Left out, no snowmaking is assumed ahead of time.
  snowmakingForecast: z.enum(['none', 'predicted']).optional(),
  // When the resort makes snow, resort time: 'MM-DD' to 'MM-DD' inclusive
  // (from after to wraps the new year), or 'none' for a resort that makes no
  // snow. A base-depth gap is read as machine snow only inside it, and
  // predicted snowmaking stays inside it. Left out, any day can have it.
  // `points` names the model points it makes snow at (a summit too high to
  // pipe water to is left out); left out, every point.
  snowmakingSeason: SnowmakingSeasonSchema.optional(),
});
export type RefreshRequest = z.infer<typeof RefreshRequest>;

// --- Observations (docs/observations.md) ---------------------------------

const skiDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const observationBase = {
  // The record's identity in Boxel. Sending the same key again with different
  // content amends it.
  key: z.string().min(1).max(200),
  // The riding day the observation applies to (resort-local date).
  skiDay,
  // The period it covers. Leave validTo out for a point in time.
  validFrom: isoTime,
  validTo: isoTime.optional(),
  observedAt: isoTime,
  source: z.enum(['webcam', 'resort-website', 'human']),
  // Where on the mountain: an elevation, or a named location. With neither,
  // the observation applies to every model point.
  elevationM: z.number().optional().describe('m'),
  location: z.enum(['base', 'mid', 'summit', 'resort']).optional(),
  note: z.string().max(2000).optional(),
};

export const GroomingObservation = z.object({
  kind: z.literal('grooming'),
  ...observationBase,
  // 'unknown' is a camera that could not tell. It is stored and never read
  // as 'not_groomed'.
  status: z.enum(['groomed', 'not_groomed', 'unknown']),
});

export const SnowmakingObservation = z.object({
  kind: z.literal('snowmaking'),
  ...observationBase,
  // 'not_observed' and 'unknown' say nothing about what happened in the dark,
  // except that a person's 'not_observed' outweighs a sighting or an assumed
  // season (docs/observations.md).
  status: z.enum(['observed', 'not_observed', 'unknown']),
  positiveSamples: z.number().int().min(0).optional(),
  samples: z.number().int().min(0).optional(),
});

export const BaseDepthObservation = z
  .object({
    kind: z.literal('base_depth'),
    ...observationBase,
    // 'not_reported': the resort's report was read and carried no depth.
    // 'unavailable': the report could not be read.
    status: z.enum(['reported', 'not_reported', 'unavailable']),
    depthCm: z.number().min(0).max(2000).optional().describe('cm'),
    measuredWhere: z.string().max(200).optional(),
    // Reset the managed snowpack to this depth: from this reading on, the
    // managed chain starts again from a seed of depthCm (like an initialize
    // with baseDepthCm), instead of reading only its change as machine snow.
    reset: z.boolean().optional(),
  })
  .refine((o) => o.status !== 'reported' || o.depthCm !== undefined, {
    message: 'a reported base depth needs depthCm',
  })
  .refine((o) => !o.reset || o.status === 'reported', {
    message: 'only a reported base depth can reset the model',
  })
  // A seed always holds at least an hour of machine snow, and the initialize
  // seed's baseDepthCm stops at 1000.
  .refine(
    (o) =>
      !o.reset ||
      (o.depthCm !== undefined && o.depthCm > 0 && o.depthCm <= 1000),
    { message: 'a reset needs 0 < depthCm <= 1000' },
  );

export const Observation = z.union([
  GroomingObservation,
  SnowmakingObservation,
  BaseDepthObservation,
]);
export type Observation = z.infer<typeof Observation>;
export type ObservationKind = Observation['kind'];

export const ObservationBatchRequest = z.object({
  idempotencyKey: z.string().min(1).max(200),
  // Everything observed up to this time has been sent.
  through: isoTime,
  observations: z.array(Observation).max(5000),
});
export type ObservationBatchRequest = z.infer<typeof ObservationBatchRequest>;

// Whether a point has a usable snow column over the result window, as a
// physical fact: the modelled depth against a fixed threshold. What it means
// (a season over, a run closed) is the caller's call. See
// docs/api/result-document.md#column.
export const Column = z.object({
  // 'present': the modelled depth reaches thresholdCm at some hour of the
  // window. 'melted_out': it stays below thresholdCm at every hour.
  // 'not_modelled': SNOWPACK could not model the point.
  state: z.enum(['present', 'melted_out', 'not_modelled']),
  thresholdCm: z.number().describe('cm, the usable-column depth'),
  snowDepthCm: n('cm at window.from; null when not modelled'),
  maxSnowDepthCm: n('cm, the most over the window; null when not modelled'),
  // When the depth last fell below thresholdCm and stayed below through the
  // window's end, when known; it may be before window.from. Null while the
  // column is still present at the window's end, or when it is not known.
  meltedOutAt: isoTime.nullable(),
  reason: z.enum(['below_threshold', 'model_diverged']).nullable(),
  message: z.string().nullable(),
});
export type Column = z.infer<typeof Column>;

// What the managed chain did at one model point, returned with a result.
export const ManagedPoint = z.object({
  // The managed (machine snow and grooming) column over the window. Machine
  // snow can outlast the natural column. Absent on results made before it
  // was added.
  column: Column.optional(),
  // Depth of the undisturbed snowpack at the same time, for comparison.
  naturalSnowDepthCm: z.number().describe('cm at the checkpoint'),
  // The first day the managed chain covers; earlier observations are stored
  // but not applied.
  appliedFrom: isoTime,
  // Set when the season was initialized with a reported base depth and this
  // point was seeded: the managed chain started at `appliedFrom` from a
  // snowpack of `depthCm` (as close to `reportedCm` as whole machine-snow
  // hours allow): the natural spin-up with machine snow on top. `naturalCm`
  // is the spin-up's depth before the seed's cold window, which settles it a
  // little, so it is an upper bound on the natural snow under the machine
  // snow at `appliedFrom`; 0 for a seed built from bare ground. Null when
  // the chain started from the spin-up alone; absent on results made before
  // it was added. `naturalCm` is absent on results made before it was added.
  seed: z
    .object({
      reportedCm: z.number().describe('cm'),
      depthCm: z.number().describe('cm at appliedFrom'),
      naturalCm: z
        .number()
        .optional()
        .describe('cm of natural spin-up the seed was built on'),
    })
    .nullable()
    .optional(),
  // Set when a base-depth reading marked `reset` applies: the managed chain
  // starts again at `at` (= appliedFrom) from machine snow of `depthCm`, as
  // close to `reportedCm` as whole hours allow. Null when no reset applies;
  // absent on results made before it was added.
  reset: z
    .object({
      observationKey: z.string(),
      at: isoTime,
      reportedCm: z.number().describe('cm'),
      depthCm: z.number().describe('cm at `at`'),
    })
    .nullable()
    .optional(),
  groomedNights: z.array(
    z.object({
      time: isoTime,
      basis: z.enum(['observed', 'default']),
      observationKey: z.string().nullable(),
      source: z.string().nullable().describe('webcam or human, when observed'),
    }),
  ),
  // Grooming inside the result's own window. The first UTC day can hold a
  // pass that was observed (the window starts at 00:00 UTC, and last night's
  // grooming usually falls after that); later nights follow the default.
  forecast: z.object({
    today: z.object({
      // 'observed': a groomer was seen. 'default': assumed from the caller's
      // default. 'not_groomed': someone watched and saw none. 'none': nothing
      // is known and nothing was assumed.
      status: z.enum(['observed', 'default', 'not_groomed', 'none']),
      time: isoTime.nullable(),
      observationKey: z.string().nullable(),
      source: z.string().nullable(),
    }),
    laterNights: z.enum(['nightly', 'none']),
    // Machine snow assumed over the forecast. It is a prediction from the
    // resort's recent behaviour, never an observation.
    snowmaking: z.object({
      mode: z.enum(['none', 'predicted']),
      nights: z.array(
        z.object({
          day: skiDay.describe('UTC day'),
          hours: z.number().int(),
          from: isoTime,
          to: isoTime,
        }),
      ),
      // Share of the cold hours in the last weeks in which the resort made
      // snow; null when there were too few cold hours to tell.
      utilisation: z.number().nullable(),
      recentColdHours: z.number().int(),
      recentMachineSnowHours: z.number().int(),
      // Depth one recent machine-snow hour left on the ground. The predicted
      // hours are scaled by it; null when not known.
      depthPerHourCm: z.number().nullable(),
      // While the managed chain is younger than the 14-day lookback (just
      // onboarded, or restarted by a reset) and its own record is too thin,
      // the latest snowmaking sighting decides: 'seen_recently' assumes a
      // typical share of cold, dry night hours; 'not_seen_recently' none;
      // 'short_history' none, with nothing seen either way.
      // 'base_established': none, because the base is already as deep as
      // resorts build it and no guns were seen. 'no_snowmaking': none,
      // because the resort makes no snow, or none at this point. 'assumed':
      // the request's snowmakingSeason says to assume it.
      reason: z.enum([
        'not_requested',
        'no_snowmaking',
        'recent_production',
        'none_recently',
        'too_few_cold_hours',
        'seen_recently',
        'not_seen_recently',
        'short_history',
        'base_established',
        'assumed',
      ]),
      // The sighting behind 'seen_recently' or 'not_seen_recently'; null
      // otherwise. Absent on results made before it was added.
      sighting: z
        .object({
          observationKey: z.string(),
          status: z.enum(['observed', 'not_observed']),
          validFrom: isoTime,
        })
        .nullable()
        .optional(),
    }),
  }),
  technicalSnow: z.array(
    z.object({
      day: skiDay.describe('UTC day'),
      hours: z.number().int().describe('hours of machine snow added'),
      // 'assumed': nobody saw it; the request's snowmakingSeason assumes it.
      basis: z.array(z.enum(['observed', 'base_depth', 'assumed'])),
    }),
  ),
  baseDepth: z.array(
    z.object({
      observationKey: z.string(),
      comparedAt: isoTime,
      reportedCm: z.number().describe('cm'),
      modelledBeforeCm: z.number().describe('cm, before any correction'),
      modelledAfterCm: z.number().describe('cm, after the correction'),
      addedHours: z.number().int(),
      removedHours: z.number().int(),
      // Reported minus modelled after the correction. Not forced in.
      residualCm: z.number().describe('cm'),
      // How the gap was read: machine snow added or taken back, a weather
      // error left as it is, or within the tolerance. Absent on results made
      // before it was added.
      readAs: z
        .enum(['within_tolerance', 'machine_snow', 'weather_error'])
        .optional(),
      // Why a gap was read as a weather error; null otherwise. Absent on
      // results made before it was added.
      readAsReason: z
        .enum([
          'no_snowmaking',
          'outside_snowmaking_season',
          'after_storm',
          'no_cold_hours',
          'no_machine_snow_to_take_back',
          'no_earlier_reading',
          'report_did_not_rise',
          'report_did_not_fall',
          'base_established',
        ])
        .nullable()
        .optional(),
      // What the report changed by since the previous reading (or the seed
      // or reset), less what the model changed by. Null on an unseeded
      // chain's first reading. Absent on results made before it was added.
      changeCm: z.number().describe('cm').nullable().optional(),
      note: z.string().nullable(),
    }),
  ),
  // Reported base-depth readings for this point from `appliedFrom` to the end
  // of asOf's UTC day that this refresh did not answer, and why:
  // 'no_days_before' when the reading is on the chain's first day and the
  // refresh's asOf is too, so no earlier day can take machine snow (the first
  // refresh on a later UTC day answers it); 'at_chain_start' when the reading
  // is at `appliedFrom` itself, which no refresh answers; 'reset_not_modelled'
  // when a reset reading's seed could not be modelled (SNOWPACK diverged), so
  // the chain did not restart from it; 'superseded_by_reset' when the reading
  // comes after the reset that applies but on its UTC day, which the reset
  // wins. Absent on results
  // made before it was added, and on a point whose managed chain could not be
  // modelled.
  unappliedBaseDepth: z
    .array(
      z.object({
        observationKey: z.string(),
        validFrom: isoTime,
        reason: z.enum([
          'no_days_before',
          'at_chain_start',
          'reset_not_modelled',
          'superseded_by_reset',
        ]),
      }),
    )
    .optional(),
});
export type ManagedPoint = z.infer<typeof ManagedPoint>;

export const JobStatus = z.enum([
  'queued',
  'running',
  'blocked',
  'complete',
  'failed',
]);
export type JobStatus = z.infer<typeof JobStatus>;

export const ForcingHour = z.object({
  time: isoTime,
  airTempC: n('°C'),
  relativeHumidityPct: n('%'),
  windSpeedMs: n('m/s at 10 m'),
  windDirectionDeg: n('degrees from north'),
  shortwaveWm2: n('W/m² incoming shortwave'),
  precipitationMm: n('mm in the hour'),
  rainMm: n('mm in the hour'),
  snowfallCm: n('cm of new snow in the hour (Open-Meteo)'),
  cloudCoverPct: n('%'),
  surfacePressureHpa: n('hPa'),
});

export const MetHour = z.object({
  time: isoTime,
  snowDepthCm: n('cm'),
  sweMm: n('mm water equivalent'),
  surfaceTempC: n('°C, modelled snow/ground surface'),
  airTempC: n('°C'),
  relativeHumidityPct: n('%'),
  windSpeedMs: n('m/s'),
  incomingShortwaveWm2: n('W/m²'),
  reflectedShortwaveWm2: n('W/m²'),
  incomingLongwaveWm2: n('W/m², generated by MeteoIO'),
  outgoingLongwaveWm2: n('W/m²'),
  sensibleHeatWm2: n('W/m²'),
  latentHeatWm2: n('W/m²'),
  groundHeatWm2: n('W/m²'),
  rainEnergyWm2: n('W/m²'),
  albedoFraction: n('0–1'),
  liquidWaterMm: n('mm, total liquid water in the snowpack'),
  snowfallRateMmPerH: n('mm/h water equivalent'),
  rainRateMmPerH: n('mm/h'),
  runoffMm: n('mm'),
  sublimationMm: n('mm'),
  evaporationMm: n('mm'),
  newSnow3hCm: n('cm'),
  newSnow24hCm: n('cm'),
  newSnow72hCm: n('cm'),
  precipitation24hMm: n('mm'),
  skierPenetrationCm: n('cm'),
  surfaceHoarSizeMm: n('mm'),
  coldContentMjM2: n('MJ/m²'),
});

export const Layer = z.object({
  topHeightCm: z.number().describe('cm above ground'),
  thicknessCm: z.number().describe('cm'),
  depthCm: z.number().describe('cm below the snow surface to the layer top'),
  densityKgM3: n('kg/m³'),
  temperatureC: n('°C'),
  liquidWaterPct: n('% by volume'),
  ageDays: n('days'),
  grainSizeMm: n('mm'),
  bondSizeMm: n('mm'),
  dendricity: n('0–1'),
  sphericity: n('0–1'),
  coordinationNumber: n('bonds per grain'),
  grainTypeCode: n('Swiss F1F2F3 code'),
  grainTypePrimary: z
    .string()
    .nullable()
    .describe(
      'IACS class of F1, or subclass PPgp/FCxr; MM for dry technical snow',
    ),
  grainTypeSecondary: z
    .string()
    .nullable()
    .describe(
      'IACS class of F2, or subclass PPgp/FCxr; MM for dry technical snow',
    ),
  handHardnessIndex: n('1 fist … 5 knife, 6 ice'),
  iceVolumePct: n('%'),
  airVolumePct: n('%'),
});

export const Profile = z.object({
  time: isoTime,
  snowDepthCm: z.number().describe('cm'),
  layers: z.array(Layer).describe('surface first'),
});

export const DataGap = z.object({
  pointId: z.string(),
  variable: z.string(),
  missingHours: z.number().int(),
  totalHours: z.number().int(),
});

export const PointResult = z.object({
  id: z.enum(['base', 'mid', 'summit']),
  elevationM: z.number().describe('m'),
  state: z.object({
    // The spin-up this state descends from (its initialize job id).
    lineageId: z.string().uuid(),
    checkpointValidTime: isoTime,
    snowDepthCm: z.number().describe('cm at the checkpoint'),
  }),
  forcing: z.array(ForcingHour),
  met: z.array(MetHour),
  profiles: z.array(Profile),
  // `runId` and `names` are the first run; `runs` lists every run behind
  // the forecast, in time order (one on a natural result, one per span on a
  // managed one).
  files: z.object({
    runId: z.string().uuid(),
    names: z.array(z.string()),
    runs: z.array(
      z.object({
        runId: z.string().uuid(),
        from: isoTime,
        to: isoTime,
        names: z.array(z.string()),
      }),
    ),
  }),
  // The natural (weather-only) snow column over the window, on every result.
  // On a managed result the managed column is in managed.column. Absent on
  // results made before it was added.
  column: Column.optional(),
  // Present on a managed result: what was applied at this point.
  managed: ManagedPoint.optional(),
});

export const ResultDocument = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().uuid(),
  jobId: z.string().uuid(),
  resort: z.object({ id: z.string(), configVersion: z.string() }),
  season: z.string(),
  asOf: isoTime,
  window: z.object({ from: isoTime, to: isoTime }),
  generatedAt: isoTime,
  // 'natural' is weather only. 'managed' adds observed grooming and machine
  // snow, and each point then carries `managed`.
  scenario: z.enum(['natural', 'managed']),
  provenance: z.object({
    weatherProvider: z.literal('open-meteo'),
    weatherModel: z.string(),
    weatherRetrievedAt: isoTime,
    // 'archived' when the whole window was in the past at retrieval time
    // (a hindcast), 'forecast' when it was all in the future, else 'mixed'.
    weatherKind: z.enum(['archived', 'forecast', 'mixed']),
    snowpackVersion: z.string(),
    serviceVersion: z.string(),
    // On a managed result: the caller had sent every observation up to here.
    observationsThrough: isoTime.nullable().optional(),
    managedRulesVersion: z.string().optional(),
    // Snow columns this job dropped to bare ground: a saved state that had
    // melted through the column threshold, or a run restarted after SNOWPACK
    // failed on a thin snowpack.
    bareGroundRestarts: z
      .array(
        z.object({
          pointId: z.string(),
          scenario: z.enum(['natural', 'managed']),
          at: isoTime,
          snowDepthCm: z.number().describe('cm dropped'),
          reason: z.enum(['below_threshold', 'model_diverged']),
          message: z.string().nullable(),
        }),
      )
      .optional(),
    // Runs this job repeated with ATMOSPHERIC_STABILITY = NEUTRAL after
    // SNOWPACK's computation failed on a column too deep to drop.
    stabilityFallbacks: z
      .array(
        z.object({
          pointId: z.string(),
          scenario: z.enum(['natural', 'managed']),
          from: isoTime,
          to: isoTime,
          stability: z.literal('NEUTRAL'),
          message: z.string(),
        }),
      )
      .optional(),
    // Runs this job repeated with a shorter calculation step after SNOWPACK's
    // computation failed on a column too deep to drop.
    stepFallbacks: z
      .array(
        z.object({
          pointId: z.string(),
          scenario: z.enum(['natural', 'managed']),
          from: isoTime,
          to: isoTime,
          stepMinutes: z.number().describe('minutes'),
          message: z.string(),
        }),
      )
      .optional(),
  }),
  points: z.array(PointResult),
  dataGaps: z.array(DataGap),
});
export type ResultDocument = z.infer<typeof ResultDocument>;
export type PointResult = z.infer<typeof PointResult>;

export function contractJsonSchema() {
  return {
    schemaVersion: SCHEMA_VERSION,
    // POST /v1/resorts: the resort config, the same schema as the YAML seeds.
    addResortRequest: z.toJSONSchema(ResortConfigSchema, { io: 'input' }),
    initializeRequest: z.toJSONSchema(InitializeRequest, { io: 'input' }),
    refreshRequest: z.toJSONSchema(RefreshRequest, { io: 'input' }),
    observationBatchRequest: z.toJSONSchema(ObservationBatchRequest, {
      io: 'input',
    }),
    resultDocument: z.toJSONSchema(ResultDocument),
  };
}
