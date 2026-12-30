import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import type { Config } from '../config.ts';
import {
  SCHEMA_VERSION,
  type ManagedPoint,
  type PointResult,
  type ResultDocument,
} from '../contract/v1.ts';
import { withClient, withTransaction } from '../db.ts';
import { BlockedError } from '../errors.ts';
import {
  defaultGroomingHourUtc,
  groomingForDay,
  predictSnowmaking,
  latestSnowmakingSighting,
  precipitatingHours,
  appliesToPoint,
  snowmakingSeasonAt,
  snowmakingHours,
  type SnowmakingPrediction,
  sawNoGroomer,
  MANAGED_RULES_VERSION,
  TECH_MM_PER_STEP,
} from '../observations/plan.ts';
import {
  effectiveObservations,
  reportedThrough,
} from '../observations/store.ts';
import type {
  ModelPoint,
  Resort,
  ResortRegistry,
} from '../resorts/registry.ts';
import { addHours, spinupStart, startOfUtcDay } from '../season.ts';
import {
  columnFromMet,
  meltedOutAt,
  meltedThrough,
  notModelledColumn,
} from '../snowpack/column.ts';
import { bareGroundSno } from '../snowpack/config.ts';
import { buildSeed, SEED_TOLERANCE_CM, type Seed } from '../snowpack/seed.ts';
import {
  findGaps,
  joinRuns,
  ModelDivergedError,
  runPointResilient,
  type PointRunResult,
  type ResilientRun,
  type RunKind,
} from '../snowpack/point-run.ts';
import type { OpenMeteoClient } from '../weather/open-meteo.ts';
import {
  advanceManaged,
  establishedDepthCm,
  seedReport,
  type Checkpoint,
  type ManagedOutcome,
} from './managed.ts';
import { setProgress, type Job } from './queue.ts';

// Profiles in the result are sampled every few hours over the forecast.
export const PROFILE_INTERVAL_HOURS = 3;

type RestartLog = NonNullable<
  ResultDocument['provenance']['bareGroundRestarts']
>;
type FallbackLog = NonNullable<
  ResultDocument['provenance']['stabilityFallbacks']
>;
type StepFallbackLog = NonNullable<
  ResultDocument['provenance']['stepFallbacks']
>;
// What a job did to keep its runs going, for provenance.
interface RunLog {
  restarts: RestartLog;
  fallbacks: FallbackLog;
  stepFallbacks: StepFallbackLog;
}

interface ManagedRunInputs {
  groomingHourUtc: number | null;
  techHours: ReadonlySet<string>;
  techMmPerStep: number;
}

// A forecast run (or several joined) and the files of every run behind it.
interface Forecast {
  run: PointRunResult;
  runs: RunFiles[];
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

export interface ModelDeps {
  config: Config;
  registry: ResortRegistry;
  openMeteo: OpenMeteoClient;
  iniTemplate: string;
  snowpackVersion: string;
}

// Runs initialize and refresh jobs. Past weather advances a point's saved
// state (a checkpoint); forecasts start from a copy of it and are discarded,
// so forecast error never accumulates in the state.
export class SnowModel {
  readonly #deps: ModelDeps;

  constructor(deps: ModelDeps) {
    this.#deps = deps;
  }

  async run(job: Job): Promise<{ resultId?: string }> {
    const resort = this.#deps.registry.get(job.resortId);
    if (!resort)
      throw new BlockedError(
        'unknown_resort',
        `resort ${job.resortId} is not configured`,
      );
    if (job.kind === 'initialize') {
      await this.#initialize(job, resort);
      return {};
    }
    return { resultId: await this.#refresh(job, resort) };
  }

  // Seasonal spin-up: from bare ground before the typical opening, through
  // the start of asOf's UTC day, for every model point.
  async #initialize(job: Job, resort: Resort): Promise<void> {
    const target = startOfUtcDay(new Date(job.request.asOf));
    const policy = {
      ...resort.season,
      spinupDays: job.request.spinupDays ?? resort.season.spinupDays,
    };
    const start = spinupStart(resort.hemisphere, job.season, policy);
    if (target <= start) {
      throw new BlockedError(
        'before_spinup',
        `asOf ${target.toISOString()} is not after the spin-up start ${start.toISOString()} for season ${job.season}`,
      );
    }
    const progress: Record<string, string> = { ...job.progress };
    for (const point of resort.points) {
      const existing = await this.#checkpointFromJob(
        job,
        resort,
        point,
        target,
        'natural',
      );
      if (!existing) {
        progress[point.id] = 'running';
        await setProgress(job.id, progress);
        const run = await this.#runResilient(
          job,
          resort,
          point,
          'spinup',
          'natural',
          undefined,
          null,
          {
            from: start,
            to: target,
            initialSno: bareGroundSno(resort, point, start),
            startDepthCm: 0,
            profileIntervalHours: null,
          },
        );
        await this.#saveCheckpoint(
          job,
          resort,
          point,
          'spinup',
          run.startedAt,
          target,
          run,
          null,
        );
      }
      // A reported base depth: at the points it applies to and the resort
      // makes snow at, the managed chain starts at `target` from the natural
      // spin-up with machine snow on top, up to that depth. Where the natural
      // snowpack already reaches it, the spin-up alone is the start.
      const baseDepthCm = job.request.baseDepthCm;
      const natural = baseDepthCm
        ? await this.#checkpointFromJob(job, resort, point, target, 'natural')
        : undefined;
      if (
        baseDepthCm &&
        natural &&
        baseDepthCm - natural.snowDepthCm > SEED_TOLERANCE_CM &&
        appliesToPoint(resort, point, {
          location: job.request.baseDepthLocation,
          elevationM: job.request.baseDepthElevationM,
        }) &&
        snowmakingSeasonAt(job.request.snowmakingSeason, point.id) !== 'none' &&
        !(await this.#checkpointFromJob(job, resort, point, target, 'seed'))
      ) {
        progress[point.id] = 'running';
        await setProgress(job.id, progress);
        let seed: Seed | undefined;
        try {
          seed = await buildSeed(this.#runDeps(), {
            resort,
            point,
            at: target,
            depthCm: baseDepthCm,
            // A job queued before seeds went on natural snow keeps building
            // from bare ground, as its seed is reported (naturalCm 0).
            ...(job.request.seedOnNatural
              ? {
                  under: {
                    sno: await readFile(natural.snoPath, 'utf8'),
                    depthCm: natural.snowDepthCm,
                  },
                }
              : {}),
          });
        } catch (err) {
          if (!(err instanceof ModelDivergedError)) throw err;
          // The seed's forcing is synthetic and the same on every attempt,
          // so a retry would fail the same way. Record the failed run and
          // leave this point's managed chain on its natural start
          // (managed.seed null) rather than fail the whole initialize.
          await this.#recordRun(
            job,
            resort,
            point,
            'spinup',
            err.startedAt ?? target,
            err.failedAt ?? target,
            err.partial,
            null,
          );
        }
        if (seed)
          await this.#saveCheckpoint(
            job,
            resort,
            point,
            'spinup',
            seed.run.forcing[0] ? new Date(seed.run.forcing[0].time) : target,
            target,
            seed.run,
            null,
            { scenario: 'seed', inputsHash: null },
          );
      }
      progress[point.id] = 'complete';
      await setProgress(job.id, progress);
    }
  }

  // Advance each point's saved state to the start of asOf's UTC day with past
  // weather, then run the forecast window from a copy of it.
  async #refresh(job: Job, resort: Resort): Promise<string> {
    const target = startOfUtcDay(new Date(job.request.asOf));
    const end = addHours(target, job.request.horizonHours ?? 168);
    const fromIso = target.toISOString();
    const toIso = end.toISOString();
    const progress: Record<string, string> = { ...job.progress };
    const points: PointResult[] = [];
    const retrievals: string[] = [];
    const gaps: ResultDocument['dataGaps'] = [];
    const log: RunLog = {
      restarts: [],
      fallbacks: [],
      stepFallbacks: [],
    };
    const managed = job.request.scenario === 'managed';
    const groomingDefault = job.request.groomingDefault ?? 'none';
    const observations = managed
      ? await effectiveObservations(resort.id, { season: job.season })
      : [];

    for (const point of resort.points) {
      progress[point.id] = 'running';
      await setProgress(job.id, progress);
      let checkpoint = await this.#latestCheckpoint(
        resort,
        point,
        job.season,
        target,
      );
      if (!checkpoint) {
        throw new BlockedError(
          'not_initialized',
          `no saved state for ${resort.id}/${point.id} in season ${job.season} at or before ${target.toISOString()} for config ${resort.configVersion}; initialize the season first`,
        );
      }
      // A point SNOWPACK cannot model is reported as such (column.state
      // 'not_modelled') and the other points still run.
      let naturalFailure: ModelDivergedError | undefined;
      if (checkpoint.validTime < target) {
        try {
          const advance = await this.#runResilient(
            job,
            resort,
            point,
            'advance',
            'natural',
            log,
            checkpoint.id,
            {
              from: checkpoint.validTime,
              to: target,
              initialSno: await readFile(checkpoint.snoPath, 'utf8'),
              startDepthCm: checkpoint.snowDepthCm,
              profileIntervalHours: null,
            },
          );
          checkpoint = await this.#saveCheckpoint(
            job,
            resort,
            point,
            'advance',
            advance.startedAt,
            target,
            advance,
            checkpoint,
            undefined,
            log,
          );
        } catch (err) {
          if (!(err instanceof ModelDivergedError)) throw err;
          naturalFailure = err;
        }
      }
      // The natural state is kept current either way, and the natural column
      // is reported on every result. A managed refresh forecasts from the
      // managed state too, and reports that column beside it.
      const natural = checkpoint;
      let naturalForecast: Forecast | undefined;
      if (!naturalFailure) {
        try {
          naturalForecast = await this.#forecast(
            job,
            resort,
            point,
            'natural',
            log,
            natural,
            target,
            end,
          );
        } catch (err) {
          if (!(err instanceof ModelDivergedError)) throw err;
          naturalFailure = err;
        }
      }
      const naturalColumn = naturalForecast
        ? columnFromMet(naturalForecast.run.met, {
            from: fromIso,
            startDepthCm: natural.snowDepthCm,
            meltedOutBefore: iso(natural.meltedOutAt),
          })
        : notModelledColumn(naturalFailure!.line, iso(natural.meltedOutAt));

      let main = naturalForecast;
      let mainFailure = naturalFailure;
      let state: Checkpoint = natural;
      let applied: PointResult['managed'];
      if (managed) {
        const host = this.#managedHost(job, resort, log);
        let outcome: ManagedOutcome | undefined;
        let managedFailure: ModelDivergedError | undefined;
        try {
          outcome = await advanceManaged(host, {
            resort,
            point,
            lineageId: natural.lineageId,
            target,
            observations,
            groomingDefault,
            snowmakingSeason: job.request.snowmakingSeason,
          });
        } catch (err) {
          if (!(err instanceof ModelDivergedError)) throw err;
          managedFailure = err;
        }
        const today = groomingForDay(
          resort,
          point,
          target,
          observations,
          groomingDefault,
        );
        const todayBlock: ManagedPoint['forecast']['today'] = today
          ? {
              status: today.basis,
              time: addHours(target, today.hourUtc).toISOString(),
              observationKey: today.observationKey,
              source: today.source,
            }
          : {
              status: sawNoGroomer(resort, point, target, observations)
                ? 'not_groomed'
                : 'none',
              time: null,
              observationKey: null,
              source: null,
            };
        if (outcome) {
          state = outcome.checkpoint;
          // Snowmaking over the forecast, when asked for: the share of the
          // recent cold the resort used, applied to the cold hours ahead.
          let prediction: SnowmakingPrediction | undefined;
          if (job.request.snowmakingForecast === 'predicted') {
            const ahead = await this.#deps.openMeteo.hourly(
              resort,
              point,
              target,
              end,
            );
            prediction = predictSnowmaking({
              target,
              pastCold: outcome.coldHours,
              pastMachineSnow: outcome.machineSnowHours,
              futureCold: snowmakingHours(ahead.hours),
              timeZone: resort.location.timezone,
              season: snowmakingSeasonAt(
                job.request.snowmakingSeason,
                point.id,
              ),
              precipitating: precipitatingHours(ahead.hours),
              machineSnowDepthCm:
                outcome.checkpoint.snowDepthCm - natural.snowDepthCm,
              historyFrom: new Date(outcome.applied.appliedFrom),
              baseDepthCm: establishedDepthCm(outcome, target),
              sighting: latestSnowmakingSighting(
                resort,
                point,
                observations,
                target,
                job.request.snowmakingSeason,
              ),
            });
          }
          const predictedHours = new Set(prediction?.hours ?? []);
          let managedForecast: Forecast | undefined;
          try {
            // The window starts at 00:00 UTC, so last night's grooming usually
            // falls inside it. The first UTC day therefore runs on its own,
            // with what was observed for it, and the rest runs on from where
            // it ended, grooming on the caller's default.
            const dayEnd = new Date(
              Math.min(end.getTime(), addHours(target, 24).getTime()),
            );
            const first = await this.#forecast(
              job,
              resort,
              point,
              'managed',
              log,
              outcome.checkpoint,
              target,
              dayEnd,
              {
                groomingHourUtc: today?.hourUtc ?? null,
                techHours: predictedHours,
                techMmPerStep: TECH_MM_PER_STEP,
              },
            );
            managedForecast = first;
            if (dayEnd < end) {
              const rest = await this.#forecast(
                job,
                resort,
                point,
                'managed',
                log,
                {
                  ...outcome.checkpoint,
                  snoPath: first.run.outputSnoPath,
                  snowDepthCm: first.run.met.at(-1)?.snowDepthCm ?? 0,
                },
                dayEnd,
                end,
                {
                  groomingHourUtc:
                    groomingDefault === 'nightly'
                      ? defaultGroomingHourUtc(resort, target)
                      : null,
                  techHours: predictedHours,
                  techMmPerStep: TECH_MM_PER_STEP,
                },
              );
              managedForecast = {
                run: joinRuns(first.run, rest.run),
                runs: [...first.runs, ...rest.runs],
              };
            }
          } catch (err) {
            if (!(err instanceof ModelDivergedError)) throw err;
            managedFailure = err;
            managedForecast = undefined;
          }
          applied = {
            column: managedForecast
              ? columnFromMet(managedForecast.run.met, {
                  from: fromIso,
                  startDepthCm: outcome.checkpoint.snowDepthCm,
                  meltedOutBefore: iso(outcome.checkpoint.meltedOutAt),
                })
              : notModelledColumn(
                  managedFailure!.line,
                  iso(outcome.checkpoint.meltedOutAt),
                ),
            naturalSnowDepthCm: natural.snowDepthCm,
            ...outcome.applied,
            forecast: {
              today: todayBlock,
              laterNights: groomingDefault,
              snowmaking: snowmakingBlock(prediction),
            },
          };
          main = managedForecast;
          mainFailure = managedFailure;
        } else if (managedFailure) {
          // The managed chain itself could not be modelled, so nothing it
          // would have applied is known.
          const start = await host.startCheckpoint(point);
          applied = {
            column: notModelledColumn(managedFailure.line, null),
            naturalSnowDepthCm: natural.snowDepthCm,
            appliedFrom: (start?.validTime ?? target).toISOString(),
            seed: start ? seedReport(start) : null,
            groomedNights: [],
            technicalSnow: [],
            baseDepth: [],
            forecast: {
              today: todayBlock,
              laterNights: groomingDefault,
              snowmaking: snowmakingBlock(undefined),
            },
          };
          main = undefined;
          mainFailure = managedFailure;
        }
        // With no managed chain to build on (no spin-up start), the point
        // forecasts the natural snowpack, as before observations existed.
      }

      let forcing: PointResult['forcing'];
      let files: PointResult['files'];
      if (main) {
        forcing = main.run.forcing;
        for (const g of main.run.gaps) gaps.push({ pointId: point.id, ...g });
        retrievals.push(main.run.weather.retrievedAt);
        files = {
          runId: main.runs[0]!.runId,
          names: main.runs[0]!.names,
          runs: main.runs,
        };
      } else {
        // Not modelled: the weather over the window is still reported.
        const weather = await this.#deps.openMeteo.hourly(
          resort,
          point,
          target,
          end,
        );
        forcing = weather.hours.filter(
          (h) => h.time >= fromIso && h.time <= toIso,
        );
        for (const g of findGaps(forcing))
          gaps.push({ pointId: point.id, ...g });
        retrievals.push(weather.retrievedAt);
        const failed = mainFailure!.partial;
        files = {
          runId: failed.runId,
          names: ['io.ini', ...failed.files.map((f) => `output/${f}`)],
          runs: [],
        };
      }
      points.push({
        id: point.id,
        elevationM: point.elevationM,
        state: {
          lineageId: state.lineageId,
          checkpointValidTime: state.validTime.toISOString(),
          snowDepthCm: state.snowDepthCm,
        },
        forcing,
        met: main?.run.met ?? [],
        profiles: (main?.run.profiles ?? []).filter(
          (p) => p.time >= fromIso && p.time <= toIso,
        ),
        files,
        column: naturalColumn,
        ...(applied ? { managed: applied } : {}),
      });
      progress[point.id] = 'complete';
      await setProgress(job.id, progress);
    }

    const retrievedAt = retrievals.sort()[0] ?? new Date().toISOString();
    const document: ResultDocument = {
      schemaVersion: SCHEMA_VERSION,
      id: randomUUID(),
      jobId: job.id,
      resort: { id: resort.id, configVersion: resort.configVersion },
      season: job.season,
      asOf: job.request.asOf,
      window: { from: fromIso, to: toIso },
      generatedAt: new Date().toISOString(),
      scenario: managed ? 'managed' : 'natural',
      provenance: {
        weatherProvider: 'open-meteo',
        weatherModel: resort.weather.model,
        weatherRetrievedAt: retrievedAt,
        weatherKind:
          toIso <= retrievedAt
            ? 'archived'
            : fromIso >= retrievedAt
              ? 'forecast'
              : 'mixed',
        snowpackVersion: this.#deps.snowpackVersion,
        serviceVersion: this.#deps.config.serviceVersion,
        ...(managed
          ? {
              observationsThrough:
                (await reportedThrough(resort.id))?.toISOString() ?? null,
              managedRulesVersion: MANAGED_RULES_VERSION,
            }
          : {}),
        bareGroundRestarts: uniqueRestarts(log.restarts),
        stabilityFallbacks: uniqueFallbacks(log.fallbacks),
        stepFallbacks: uniqueFallbacks(log.stepFallbacks),
      },
      points,
      dataGaps: gaps,
    };
    const dir = join(this.#deps.config.dataDir, 'results');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${document.id}.json`);
    await writeFile(path, JSON.stringify(document));
    await withClient((c) =>
      c.query(
        `INSERT INTO results (id, job_id, resort_id, season, as_of, document_path)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [document.id, job.id, resort.id, job.season, job.request.asOf, path],
      ),
    );
    return document.id;
  }

  // A forecast from a copy of a saved state, never saved. Every SNOWPACK
  // execution behind it is recorded and listed, in time order.
  async #forecast(
    job: Job,
    resort: Resort,
    point: ModelPoint,
    scenario: 'natural' | 'managed',
    log: RunLog,
    from: Checkpoint,
    start: Date,
    end: Date,
    managed?: ManagedRunInputs,
  ): Promise<Forecast> {
    const run = await this.#runResilient(
      job,
      resort,
      point,
      'forecast',
      scenario,
      log,
      from.id,
      {
        from: start,
        to: end,
        initialSno: await readFile(from.snoPath, 'utf8'),
        startDepthCm: from.snowDepthCm,
        profileIntervalHours: PROFILE_INTERVAL_HOURS,
        ...(managed ? { managed } : {}),
      },
    );
    await this.#recordRun(
      job,
      resort,
      point,
      'forecast',
      run.startedAt,
      end,
      run,
      from.id,
    );
    return {
      run,
      runs: [
        ...run.failedRuns.map((f) => runFiles(f.run, f.from, f.to)),
        runFiles(run, run.startedAt, end),
      ],
    };
  }

  // runPointResilient, recording every run that failed (including, when the
  // point cannot be modelled, the one it gave up on) and logging its restarts
  // and fallbacks. Runs that save state never give up: on a column too deep
  // to drop they fall back to a shorter step, then NEUTRAL stability, then
  // bare ground, so a lineage is never stuck on hours that always fail.
  async #runResilient(
    job: Job,
    resort: Resort,
    point: ModelPoint,
    kind: RunKind,
    scenario: 'natural' | 'managed',
    log: RunLog | undefined,
    inputCheckpointId: string | null,
    opts: {
      from: Date;
      to: Date;
      initialSno: string;
      startDepthCm: number;
      profileIntervalHours: number | null;
      managed?: ManagedRunInputs;
    },
  ): Promise<ResilientRun> {
    const record = async (
      failed: Array<{ run: PointRunResult; from: Date; to: Date }>,
      did: Pick<ResilientRun, 'restarts' | 'fallbacks' | 'stepFallbacks'>,
    ) => {
      for (const f of failed)
        await this.#recordRun(
          job,
          resort,
          point,
          kind,
          f.from,
          f.to,
          f.run,
          inputCheckpointId,
        );
      log?.restarts.push(
        ...did.restarts.map((r) => ({ pointId: point.id, scenario, ...r })),
      );
      log?.fallbacks.push(
        ...did.fallbacks.map((f) => ({ pointId: point.id, scenario, ...f })),
      );
      log?.stepFallbacks.push(
        ...did.stepFallbacks.map((f) => ({
          pointId: point.id,
          scenario,
          ...f,
        })),
      );
    };
    try {
      const run = await runPointResilient(this.#runDeps(), {
        resort,
        point,
        ...opts,
        onDeepFailure: kind === 'forecast' ? 'throw' : 'bare_ground',
      });
      await record(run.failedRuns, run);
      return run;
    } catch (err) {
      if (err instanceof ModelDivergedError) {
        const from = err.startedAt ?? opts.from;
        await record(
          [
            ...err.failedRuns,
            { run: err.partial, from, to: err.failedAt ?? opts.to },
          ],
          err,
        );
      }
      throw err;
    }
  }

  #runDeps() {
    return {
      config: this.#deps.config,
      openMeteo: this.#deps.openMeteo,
      iniTemplate: this.#deps.iniTemplate,
    };
  }

  // What the managed chain needs from this model: where a lineage starts,
  // how to run one day, and how to save the state it ends in.
  #managedHost(job: Job, resort: Resort, log: RunLog) {
    return {
      startCheckpoint: async (point: ModelPoint) => {
        const latest = await this.#latestCheckpoint(
          resort,
          point,
          job.season,
          new Date(job.request.asOf),
        );
        if (!latest) return undefined;
        return withClient(async (c) => {
          const { rows } = await c.query(
            `SELECT id, lineage_id, valid_time, sno_path, snow_depth_cm, melted_out_at
             FROM state_checkpoints
             WHERE lineage_id = $1 AND point_id = $2 AND scenario = 'natural'
             ORDER BY valid_time ASC, created_at ASC LIMIT 1`,
            [latest.lineageId, point.id],
          );
          const natural = rows[0] && toCheckpoint(rows[0]);
          if (!natural) return undefined;
          // A season initialized with a reported base depth starts the
          // managed chain from its seed, at the same time as the spin-up.
          const seed = await c.query(
            `SELECT sc.id, sc.lineage_id, sc.valid_time, sc.sno_path, sc.snow_depth_cm, sc.melted_out_at,
                    (j.request->>'baseDepthCm')::float AS reported_cm,
                    (j.request->>'seedOnNatural')::boolean AS on_natural
             FROM state_checkpoints sc JOIN jobs j ON j.id = sc.lineage_id
             WHERE sc.lineage_id = $1 AND sc.point_id = $2 AND sc.scenario = 'seed'
               AND sc.valid_time = $3 AND sc.inputs_hash IS NULL
             ORDER BY sc.created_at DESC LIMIT 1`,
            [latest.lineageId, point.id, natural.validTime],
          );
          const row = seed.rows[0];
          return row
            ? {
                ...toCheckpoint(row),
                seededFromCm: Number(row.reported_cm),
                seededOnCm: row.on_natural ? natural.snowDepthCm : 0,
              }
            : natural;
        });
      },
      runDay: (
        point: ModelPoint,
        from: Date,
        initialSno: string,
        plan: { grooming: { hourUtc: number } | null; techHours: string[] },
        startDepthCm: number,
      ) =>
        this.#runResilient(
          job,
          resort,
          point,
          'advance',
          'managed',
          log,
          null,
          {
            from,
            to: addHours(from, 24),
            initialSno,
            startDepthCm,
            profileIntervalHours: null,
            managed: {
              groomingHourUtc: plan.grooming?.hourUtc ?? null,
              techHours: new Set(plan.techHours),
              techMmPerStep: TECH_MM_PER_STEP,
            },
          },
        ),
      saveManaged: (
        point: ModelPoint,
        from: Date,
        to: Date,
        run: PointRunResult,
        input: Checkpoint,
        inputsHash: string,
      ) =>
        this.#saveCheckpoint(
          job,
          resort,
          point,
          'advance',
          from,
          to,
          run,
          input,
          {
            scenario: 'managed',
            inputsHash,
          },
          log,
        ),
      weather: async (point: ModelPoint, from: Date, to: Date) =>
        (await this.#deps.openMeteo.hourly(resort, point, from, to)).hours,
      // A reset reading's seed, saved once per reading revision (its
      // observation id), depth and compare time, so every later refresh
      // reuses it and the managed days after it. A same-day reset gets one
      // at the refresh's target, then one at the end of its day.
      resetCheckpoint: async (
        point: ModelPoint,
        at: Date,
        reading: { id: string; key: string; depthCm: number },
        lineageStart: Checkpoint,
      ): Promise<Checkpoint | null> => {
        const inputsHash = `reset:${reading.id}:${reading.depthCm}`;
        const resetFrom = {
          observationKey: reading.key,
          reportedCm: reading.depthCm,
        };
        const found = await withClient(async (c) => {
          const { rows } = await c.query(
            `SELECT id, lineage_id, valid_time, sno_path, snow_depth_cm, melted_out_at
             FROM state_checkpoints
             WHERE lineage_id = $1 AND point_id = $2 AND scenario = 'seed'
               AND valid_time = $3 AND inputs_hash = $4
             ORDER BY created_at DESC LIMIT 1`,
            [lineageStart.lineageId, point.id, at, inputsHash],
          );
          return rows[0] && toCheckpoint(rows[0]);
        });
        if (found) return { ...found, resetFrom };
        let seed: Seed;
        try {
          seed = await buildSeed(this.#runDeps(), {
            resort,
            point,
            at,
            depthCm: reading.depthCm,
          });
        } catch (err) {
          if (!(err instanceof ModelDivergedError)) throw err;
          await this.#recordRun(
            job,
            resort,
            point,
            'advance',
            err.startedAt ?? at,
            err.failedAt ?? at,
            err.partial,
            null,
          );
          return null;
        }
        const saved = await this.#saveCheckpoint(
          job,
          resort,
          point,
          'advance',
          seed.run.forcing[0] ? new Date(seed.run.forcing[0].time) : at,
          at,
          seed.run,
          null,
          { scenario: 'seed', inputsHash, lineageId: lineageStart.lineageId },
          log,
        );
        return { ...saved, resetFrom };
      },
    };
  }

  // The newest natural state at or before `notAfter` in the lineage of the
  // most recent completed spin-up for this season and configuration.
  async #latestCheckpoint(
    resort: Resort,
    point: ModelPoint,
    season: string,
    notAfter: Date,
  ): Promise<Checkpoint | undefined> {
    return withClient(async (c) => {
      const { rows } = await c.query(
        `SELECT sc.id, sc.lineage_id, sc.valid_time, sc.sno_path, sc.snow_depth_cm, sc.melted_out_at
         FROM state_checkpoints sc
         WHERE sc.point_id = $3 AND sc.valid_time <= $5 AND sc.scenario = 'natural'
           AND sc.lineage_id = (
             SELECT j.id FROM jobs j
             WHERE j.kind = 'initialize' AND j.status = 'complete'
               AND j.resort_id = $1 AND j.season = $2
               AND EXISTS (
                 SELECT 1 FROM state_checkpoints s
                 WHERE s.lineage_id = j.id AND s.resort_config_version = $4)
             ORDER BY j.finished_at DESC LIMIT 1)
         ORDER BY sc.valid_time DESC, sc.created_at DESC LIMIT 1`,
        [resort.id, season, point.id, resort.configVersion, notAfter],
      );
      return rows[0] && toCheckpoint(rows[0]);
    });
  }

  // A checkpoint this job already produced for the point (a retried attempt
  // resumes after it instead of re-running the spin-up).
  async #checkpointFromJob(
    job: Job,
    resort: Resort,
    point: ModelPoint,
    validTime: Date,
    scenario: 'natural' | 'seed',
  ): Promise<Checkpoint | undefined> {
    return withClient(async (c) => {
      const { rows } = await c.query(
        `SELECT sc.id, sc.lineage_id, sc.valid_time, sc.sno_path, sc.snow_depth_cm, sc.melted_out_at
         FROM state_checkpoints sc JOIN model_runs mr ON mr.id = sc.produced_by_run_id
         WHERE mr.job_id = $1 AND sc.resort_id = $2 AND sc.point_id = $3 AND sc.valid_time = $4
           AND sc.scenario = $5`,
        [job.id, resort.id, point.id, validTime, scenario],
      );
      return rows[0] && toCheckpoint(rows[0]);
    });
  }

  async #saveCheckpoint(
    job: Job,
    resort: Resort,
    point: ModelPoint,
    kind: RunKind,
    from: Date,
    to: Date,
    run: PointRunResult,
    // The state this run started from; null for a spin-up from bare ground,
    // which starts a new lineage named after its job.
    input: Checkpoint | null,
    chain: {
      scenario: 'natural' | 'managed' | 'seed';
      inputsHash: string | null;
      // The lineage of a state built from bare ground inside an existing
      // lineage (a reset seed), when there is no input to inherit it from.
      lineageId?: string;
    } = {
      scenario: 'natural',
      inputsHash: null,
    },
    log?: RunLog,
  ): Promise<Checkpoint> {
    const lineageId = input?.lineageId ?? chain.lineageId ?? job.id;
    const dir = join(
      this.#deps.config.dataDir,
      'states',
      resort.id,
      point.id,
      job.season.replace('/', '-'),
    );
    await mkdir(dir, { recursive: true });
    const snoPath = join(
      dir,
      `${to.toISOString().replace(/[:]/g, '')}.${run.runId}.sno`,
    );
    // A column that melted through the threshold during the run is saved as
    // bare ground: the next run starts clean and builds a new column from the
    // next snowfall, instead of carrying a few degenerate centimetres on.
    const endDepthCm = run.met.at(-1)?.snowDepthCm ?? 0;
    const drop = meltedThrough(run.met);
    if (drop) {
      await writeFile(snoPath, bareGroundSno(resort, point, to));
      log?.restarts.push({
        pointId: point.id,
        // A seed is the managed chain's start.
        scenario: chain.scenario === 'seed' ? 'managed' : chain.scenario,
        at: to.toISOString(),
        snowDepthCm: endDepthCm,
        reason: 'below_threshold',
        message: null,
      });
    } else {
      await copyFile(run.outputSnoPath, snoPath);
    }
    const snowDepthCm = drop ? 0 : endDepthCm;
    const meltedOut = meltedOutAt(run.met, iso(input?.meltedOutAt ?? null));
    const id = randomUUID();
    await withTransaction(async (c) => {
      await this.#insertRun(
        c,
        job,
        resort,
        point,
        kind,
        from,
        to,
        run,
        input?.id ?? null,
      );
      await c.query(
        `INSERT INTO state_checkpoints
           (id, lineage_id, resort_id, point_id, season, valid_time, sno_path, produced_by_run_id,
            resort_config_version, snow_depth_cm, scenario, inputs_hash, melted_out_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          id,
          lineageId,
          resort.id,
          point.id,
          job.season,
          to,
          snoPath,
          run.runId,
          resort.configVersion,
          snowDepthCm,
          chain.scenario,
          chain.inputsHash,
          meltedOut,
        ],
      );
    });
    return {
      id,
      lineageId,
      validTime: to,
      snoPath,
      snowDepthCm,
      meltedOutAt: meltedOut ? new Date(meltedOut) : null,
    };
  }

  async #recordRun(
    job: Job,
    resort: Resort,
    point: ModelPoint,
    kind: RunKind,
    from: Date,
    to: Date,
    run: PointRunResult,
    inputCheckpointId: string | null,
  ): Promise<void> {
    await withClient((c) =>
      this.#insertRun(
        c,
        job,
        resort,
        point,
        kind,
        from,
        to,
        run,
        inputCheckpointId,
      ),
    );
  }

  async #insertRun(
    c: PoolClient,
    job: Job,
    resort: Resort,
    point: ModelPoint,
    kind: RunKind,
    from: Date,
    to: Date,
    run: PointRunResult,
    inputCheckpointId: string | null,
  ): Promise<void> {
    await c.query(
      `INSERT INTO model_runs
         (id, job_id, resort_id, point_id, season, kind, valid_from, valid_to,
          input_checkpoint_id, run_dir, snowpack_version, resort_config_version,
          weather_provider, weather_model, weather_retrieved_at, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        run.runId,
        job.id,
        resort.id,
        point.id,
        job.season,
        kind,
        from,
        to,
        inputCheckpointId,
        run.runDir,
        this.#deps.snowpackVersion,
        resort.configVersion,
        run.weather.provider,
        run.weather.model,
        run.weather.retrievedAt,
        run.durationMs,
      ],
    );
  }
}

// A prediction as the result reports it: hours grouped into UTC days.
function snowmakingBlock(
  p: SnowmakingPrediction | undefined,
): NonNullable<PointResult['managed']>['forecast']['snowmaking'] {
  if (!p) {
    return {
      mode: 'none',
      nights: [],
      utilisation: null,
      recentColdHours: 0,
      recentMachineSnowHours: 0,
      depthPerHourCm: null,
      reason: 'not_requested',
      sighting: null,
    };
  }
  const byDay = new Map<string, string[]>();
  for (const h of p.hours)
    byDay.set(h.slice(0, 10), [...(byDay.get(h.slice(0, 10)) ?? []), h]);
  return {
    mode: 'predicted',
    nights: [...byDay.entries()].map(([day, hours]) => ({
      day,
      hours: hours.length,
      from: hours[0]!,
      to: hours.at(-1)!,
    })),
    utilisation: p.utilisation,
    recentColdHours: p.recentColdHours,
    recentMachineSnowHours: p.recentMachineSnowHours,
    depthPerHourCm: p.depthPerHourCm,
    reason: p.reason,
    sighting: p.sighting,
  };
}

type RunFiles = PointResult['files']['runs'][number];

// One run's id, the span it simulated and its native files.
function runFiles(run: PointRunResult, from: Date, to: Date): RunFiles {
  return {
    runId: run.runId,
    from: from.toISOString(),
    to: to.toISOString(),
    names: ['io.ini', ...run.files.map((f) => `output/${f}`)],
  };
}

// One restart per point, scenario, time and reason: the managed chain's
// trial runs can repeat a day.
function uniqueFallbacks<
  F extends { pointId: string; scenario: string; from: string; to: string },
>(log: F[]): F[] {
  const seen = new Map<string, F>();
  for (const f of log)
    seen.set(`${f.pointId}|${f.scenario}|${f.from}|${f.to}`, f);
  return [...seen.values()].sort(
    (a, b) =>
      a.from.localeCompare(b.from) || a.pointId.localeCompare(b.pointId),
  );
}

function uniqueRestarts(log: RestartLog): RestartLog {
  const seen = new Map<string, RestartLog[number]>();
  for (const r of log)
    seen.set(`${r.pointId}|${r.scenario}|${r.at}|${r.reason}`, r);
  return [...seen.values()].sort(
    (a, b) => a.at.localeCompare(b.at) || a.pointId.localeCompare(b.pointId),
  );
}

function toCheckpoint(r: {
  id: string;
  lineage_id: string;
  valid_time: Date;
  sno_path: string;
  snow_depth_cm: number;
  melted_out_at: Date | null;
}): Checkpoint {
  return {
    id: r.id,
    lineageId: r.lineage_id,
    validTime: r.valid_time,
    snoPath: r.sno_path,
    snowDepthCm: r.snow_depth_cm,
    meltedOutAt: r.melted_out_at,
  };
}
