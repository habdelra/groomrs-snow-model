import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { ResultDocument } from '../../src/contract/v1.ts';
import type { Resort, ResortRegistry } from '../../src/resorts/registry.ts';
import type { SnowmakingSeason } from '../../src/observations/plan.ts';
import type {
  HourlyWeather,
  OpenMeteoClient,
} from '../../src/weather/open-meteo.ts';

// SnowModel itself, driven job by job, with SNOWPACK replaced by the fake in
// test/helpers (plan mode) and the weather stubbed. It needs only the
// stack's Postgres, and works in its own scratch database, so nothing here
// touches the service's data. It pins down what a client can't easily
// provoke: a point SNOWPACK cannot model, a deep-column failure while state
// advances, a melt-out carried from one saved state to the next, a
// base-depth reading the managed chain can't answer yet, and a managed chain
// seeded from a reported base depth.

const FAKE_SNOWPACK = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'helpers',
  'fake-snowpack.ts',
);
const DB = `groomrs_snow_model_it_${Date.now().toString(36)}`;

// Connect to the maintenance database with the same PG* settings.
async function admin(sql: string) {
  const c = new pg.Client({ database: 'postgres' });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

delete process.env.DATABASE_URL;
process.env.PGDATABASE = DB;
const db = await import('../../src/db.ts');
const queue = await import('../../src/jobs/queue.ts');
const { SnowModel } = await import('../../src/jobs/model.ts');
const { loadConfig } = await import('../../src/config.ts');
const { parseResort } = await import('../../src/resorts/registry.ts');
const { readIniTemplate } = await import('../../src/snowpack/config.ts');
const { storeBatch } = await import('../../src/observations/store.ts');

const dataDir = await mkdtemp(join(tmpdir(), 'snow-model-recovery-'));

before(async () => {
  await admin(`CREATE DATABASE ${DB}`);
  await db.migrateToLatest();
});

after(async () => {
  await db.closePool();
  await admin(`DROP DATABASE IF EXISTS ${DB}`);
  await rm(dataDir, { recursive: true, force: true });
  delete process.env.FAKE_SNOWPACK_PLAN;
});

function resort(id: string): Resort {
  return parseResort(`
id: ${id}
name: Test ${id}
location: { country: US, region: X, latitude: 40.82, longitude: -75.51, timezone: America/New_York }
hemisphere: north
elevationsM: { base: 100, summit: 500 }
season: { typicalOpening: '01-05', typicalClosing: '03-31', spinupDays: 5 }
weather: { provider: open-meteo, model: ecmwf_ifs025 }
`);
}

function weather(start: Date, end: Date): HourlyWeather[] {
  const hours: HourlyWeather[] = [];
  for (let t = start.getTime(); t <= end.getTime(); t += 3_600_000) {
    hours.push({
      time: new Date(t).toISOString(),
      airTempC: -4,
      relativeHumidityPct: 60,
      windSpeedMs: 3,
      windDirectionDeg: 270,
      shortwaveWm2: 0,
      precipitationMm: 0,
      rainMm: 0,
      snowfallCm: 0,
      cloudCoverPct: 40,
      surfacePressureHpa: null,
    });
  }
  return hours;
}

function modelFor(r: Resort) {
  return new SnowModel({
    config: {
      ...loadConfig({}),
      dataDir,
      snowpackBin: FAKE_SNOWPACK,
      snowpackTimeoutMs: 30_000,
    },
    registry: { get: () => r } as unknown as ResortRegistry,
    openMeteo: {
      hourly: async (_r: unknown, _p: unknown, start: Date, end: Date) => ({
        provider: 'open-meteo' as const,
        model: 'ecmwf_ifs025',
        hours: weather(start, end),
        sources: [],
        retrievedAt: '2026-03-01T00:00:00.000Z',
      }),
    } as unknown as OpenMeteoClient,
    iniTemplate: readIniTemplate(),
    snowpackVersion: '3.7.0',
  });
}

type Plan = Record<
  string,
  {
    cm: number;
    melt?: boolean;
    fail?: string;
    neutralFails?: boolean;
    cmPerTechHour?: number;
    onSno?: boolean;
  }
>;

async function run(
  r: Resort,
  plan: Plan,
  kind: 'initialize' | 'refresh',
  asOf: string,
  scenario: 'natural' | 'managed' = 'natural',
  extra: {
    baseDepthCm?: number;
    baseDepthLocation?: 'base' | 'mid' | 'summit' | 'resort';
    snowmakingSeason?: SnowmakingSeason;
    snowmakingForecast?: 'predicted';
  } = {},
): Promise<{ jobId: string; doc?: ResultDocument }> {
  process.env.FAKE_SNOWPACK_PLAN = JSON.stringify(plan);
  const { job } = await queue.createJob({
    kind,
    resortId: r.id,
    season: '2025/26',
    idempotencyKey: `${r.id}/${kind}/${asOf}`,
    request: {
      input: {},
      asOf,
      ...(extra.baseDepthCm !== undefined
        ? { baseDepthCm: extra.baseDepthCm, seedOnNatural: true as const }
        : {}),
      ...(extra.baseDepthLocation
        ? { baseDepthLocation: extra.baseDepthLocation }
        : {}),
      ...(extra.snowmakingSeason
        ? { snowmakingSeason: extra.snowmakingSeason }
        : {}),
      ...(kind === 'refresh'
        ? {
            horizonHours: 48,
            scenario,
            groomingDefault: 'none',
            snowmakingForecast: extra.snowmakingForecast ?? 'none',
          }
        : {}),
    },
  });
  const { resultId } = await modelFor(r).run(job);
  await queue.finishJob(job.id, 'complete', resultId ? { resultId } : {});
  if (!resultId) return { jobId: job.id };
  const rows = await db.withClient((c) =>
    c.query<{ document_path: string }>(
      'SELECT document_path FROM results WHERE id = $1',
      [resultId],
    ),
  );
  return {
    jobId: job.id,
    doc: JSON.parse(await readFile(rows.rows[0]!.document_path, 'utf8')),
  };
}

async function checkpoints(resortId: string, pointId: string) {
  return db.withClient(async (c) => {
    const { rows } = await c.query<{
      valid_time: Date;
      snow_depth_cm: number;
      melted_out_at: Date | null;
    }>(
      `SELECT valid_time, snow_depth_cm, melted_out_at FROM state_checkpoints
       WHERE resort_id = $1 AND point_id = $2 ORDER BY valid_time`,
      [resortId, pointId],
    );
    return rows;
  });
}

const LINE = /Temperature out of bound at beginning of iteration!/;

describe('model recovery with a fake SNOWPACK', () => {
  test('a point whose forecast cannot be modelled is reported, and the job completes', async () => {
    const r = resort('recovery-forecast');
    const plan: Plan = {
      BASE: { cm: 30 },
      SUMMIT: { cm: 30, fail: 'forecast', neutralFails: true },
    };
    await run(r, plan, 'initialize', '2026-01-10T06:00:00Z');
    const { doc } = await run(r, plan, 'refresh', '2026-01-11T06:00:00Z');
    assert.ok(doc);
    const [base, summit] = doc.points;
    assert.equal(base!.column!.state, 'present');
    assert.equal(base!.met.length, 49);

    assert.equal(summit!.column!.state, 'not_modelled');
    assert.equal(summit!.column!.reason, 'model_diverged');
    assert.match(summit!.column!.message!, LINE);
    assert.equal(summit!.column!.snowDepthCm, null);
    // The weather is still there; the modelled snow is not.
    assert.equal(summit!.forcing.length, 49);
    assert.equal(summit!.forcing[0]!.time, doc.window.from);
    assert.deepEqual(summit!.met, []);
    assert.deepEqual(summit!.profiles, []);
    assert.deepEqual(summit!.files.runs, []);
    assert.ok(summit!.files.runId);
    assert.equal(summit!.state.snowDepthCm, 30);
    // A shorter step, then NEUTRAL stability, were tried first.
    assert.deepEqual(
      doc.provenance.stepFallbacks!.map((f) => [f.pointId, f.from]),
      [['summit', doc.window.from]],
    );
    assert.deepEqual(
      doc.provenance.stabilityFallbacks!.map((f) => [f.pointId, f.from]),
      [['summit', doc.window.from]],
    );
  });

  test('a deep-column failure while advancing never leaves a point stuck', async () => {
    const r = resort('recovery-advance');
    const plan: Plan = {
      BASE: { cm: 30 },
      SUMMIT: { cm: 30, fail: 'always', neutralFails: true },
    };
    // The spin-up starts from bare ground, which the fake never fails.
    await run(r, plan, 'initialize', '2026-01-10T06:00:00Z');
    const first = await run(r, plan, 'refresh', '2026-01-11T06:00:00Z');
    // The advance from 10 Jan failed with every setting, so it restarted
    // from bare ground at the last hour before the failure and saved a state.
    assert.deepEqual(
      first.doc!.provenance.bareGroundRestarts!.map((b) => [
        b.pointId,
        b.scenario,
        b.at,
        b.snowDepthCm,
        b.reason,
      ]),
      [['summit', 'natural', '2026-01-10T05:00:00.000Z', 30, 'model_diverged']],
    );
    assert.equal(first.doc!.points[1]!.column!.state, 'not_modelled');

    const second = await run(r, plan, 'refresh', '2026-01-12T06:00:00Z');
    const states = await checkpoints(r.id, 'summit');
    assert.deepEqual(
      states.map((s) => s.valid_time.toISOString()),
      [
        '2026-01-10T00:00:00.000Z',
        '2026-01-11T00:00:00.000Z',
        '2026-01-12T00:00:00.000Z',
      ],
    );
    // The second refresh advanced from the first one's state.
    assert.equal(
      second.doc!.points[1]!.state.checkpointValidTime,
      '2026-01-12T00:00:00.000Z',
    );
  });

  test('a melt-out is carried from state to state and reported', async () => {
    const r = resort('recovery-melt');
    // The spin-up (26 Dec to 10 Jan) melts base from 10 cm to 2 cm, losing
    // most of its water: it falls below 5 cm 5/8 of the way through.
    await run(
      r,
      { BASE: { cm: 10, melt: true }, SUMMIT: { cm: 30 } },
      'initialize',
      '2026-01-10T06:00:00Z',
    );
    const [spun] = await checkpoints(r.id, 'base');
    assert.equal(spun!.snow_depth_cm, 0, 'saved as bare ground');
    assert.ok(spun!.melted_out_at);
    const meltedOutAt = spun!.melted_out_at.toISOString();
    assert.ok(meltedOutAt > '2025-12-31' && meltedOutAt < '2026-01-10');

    const { doc } = await run(
      r,
      { BASE: { cm: 0 }, SUMMIT: { cm: 30 } },
      'refresh',
      '2026-01-11T06:00:00Z',
    );
    const advanced = await checkpoints(r.id, 'base');
    assert.equal(advanced.at(-1)!.melted_out_at?.toISOString(), meltedOutAt);
    assert.deepEqual(doc!.points[0]!.column, {
      state: 'melted_out',
      thresholdCm: 5,
      snowDepthCm: 0,
      maxSnowDepthCm: 0,
      meltedOutAt,
      reason: 'below_threshold',
      message:
        'modelled snow depth stayed below 5 cm in all 49 hours of the window (max 0 cm)',
    });
    assert.equal(doc!.points[1]!.column!.state, 'present');
  });

  test('a base-depth reading on the setup day waits for the next UTC day, and one at the chain start is never answered', async () => {
    const r = resort('recovery-unapplied');
    const plan: Plan = { BASE: { cm: 30 }, SUMMIT: { cm: 30 } };
    // The chain starts at 10 Jan 00:00 UTC.
    await run(r, plan, 'initialize', '2026-01-10T06:00:00Z');
    const reading = (key: string, validFrom: string) => ({
      kind: 'base_depth' as const,
      key,
      skiDay: '2026-01-10',
      status: 'reported' as const,
      depthCm: 60,
      location: 'resort' as const,
      validFrom,
      observedAt: '2026-01-10T12:00:00Z',
      source: 'resort-website' as const,
    });
    await storeBatch(r, {
      idempotencyKey: 'it/recovery-unapplied/1',
      through: '2026-01-10T12:00:00Z',
      observations: [
        reading('it/unapplied/midday', '2026-01-10T12:00:00Z'),
        reading('it/unapplied/midnight', '2026-01-10T00:00:00Z'),
      ],
    });
    const listed = (doc: ResultDocument | undefined) =>
      doc!.points[0]!.managed!.unappliedBaseDepth!.map((u) => [
        u.observationKey,
        u.reason,
      ]);

    // Refreshed the same UTC day: neither reading has a day before it.
    const sameDay = await run(
      r,
      plan,
      'refresh',
      '2026-01-10T18:00:00Z',
      'managed',
    );
    assert.deepEqual(listed(sameDay.doc), [
      ['it/unapplied/midnight', 'at_chain_start'],
      ['it/unapplied/midday', 'no_days_before'],
    ]);
    assert.deepEqual(sameDay.doc!.points[0]!.managed!.baseDepth, []);

    // The next UTC day answers the midday reading; the midnight one stays out.
    const nextDay = await run(
      r,
      plan,
      'refresh',
      '2026-01-11T06:00:00Z',
      'managed',
    );
    assert.deepEqual(listed(nextDay.doc), [
      ['it/unapplied/midnight', 'at_chain_start'],
    ]);
    assert.deepEqual(
      nextDay.doc!.points[0]!.managed!.baseDepth.map((b) => [
        b.observationKey,
        b.comparedAt,
      ]),
      [['it/unapplied/midday', '2026-01-11T00:00:00.000Z']],
    );
  });

  test('a season initialized with a reported base depth starts the managed chain from it', async () => {
    const r = resort('recovery-seed');
    // The natural spin-up has no machine snow, so it stays bare; the seed's
    // machine-snow hours build depth.
    const plan: Plan = {
      BASE: { cm: 0, cmPerTechHour: 3.4 },
      SUMMIT: { cm: 0, cmPerTechHour: 3.4 },
    };
    const init = await run(
      r,
      plan,
      'initialize',
      '2026-01-10T06:00:00Z',
      'natural',
      { baseDepthCm: 25 },
    );
    const seeds = await db.withClient(async (c) => {
      const { rows } = await c.query<{
        point_id: string;
        valid_time: Date;
        snow_depth_cm: number;
        lineage_id: string;
      }>(
        `SELECT point_id, valid_time, snow_depth_cm, lineage_id FROM state_checkpoints
         WHERE resort_id = $1 AND scenario = 'seed' ORDER BY point_id`,
        [r.id],
      );
      return rows;
    });
    assert.deepEqual(
      seeds.map((s) => [
        s.point_id,
        s.valid_time.toISOString(),
        s.snow_depth_cm,
        s.lineage_id,
      ]),
      [
        ['base', '2026-01-10T00:00:00.000Z', 23.8, init.jobId],
        ['summit', '2026-01-10T00:00:00.000Z', 23.8, init.jobId],
      ],
    );
    // The natural chain is untouched by the seed.
    const natural = await checkpoints(r.id, 'base');
    assert.ok(
      natural.some(
        (c) =>
          c.valid_time.toISOString() === '2026-01-10T00:00:00.000Z' &&
          c.snow_depth_cm === 0,
      ),
    );

    const { doc } = await run(
      r,
      plan,
      'refresh',
      '2026-01-10T13:00:00Z',
      'managed',
    );
    for (const p of doc!.points) {
      assert.equal(p.managed!.appliedFrom, '2026-01-10T00:00:00.000Z');
      assert.deepEqual(p.managed!.seed, {
        reportedCm: 25,
        depthCm: 23.8,
        naturalCm: 0,
      });
    }
    // With no observation yet, a seeded season still refreshes managed by
    // default: the route asks hasSeededLineage.
    assert.equal(
      await queue.hasSeededLineage(r.id, '2025/26', r.configVersion),
      true,
    );

    // A season initialized without one starts from the spin-up.
    const plain = resort('recovery-no-seed');
    await run(plain, plan, 'initialize', '2026-01-10T06:00:00Z');
    const unseeded = await run(
      plain,
      plan,
      'refresh',
      '2026-01-10T13:00:00Z',
      'managed',
    );
    assert.equal(unseeded.doc!.points[0]!.managed!.seed, null);
    assert.equal(
      await queue.hasSeededLineage(plain.id, '2025/26', plain.configVersion),
      false,
    );
  });
  test('a seed goes on the natural snowpack, only where the report applies and the resort makes snow', async () => {
    // 20 cm of natural snow at both points; machine snow adds 3 cm an hour.
    const plan: Plan = {
      BASE: { cm: 20, cmPerTechHour: 3, onSno: true },
      SUMMIT: { cm: 20, cmPerTechHour: 3, onSno: true },
    };
    const seeds = async (id: string) =>
      db.withClient(async (c) => {
        const { rows } = await c.query<{ point_id: string }>(
          `SELECT point_id FROM state_checkpoints
           WHERE resort_id = $1 AND scenario = 'seed' ORDER BY point_id`,
          [id],
        );
        return rows.map((x) => x.point_id);
      });
    const managedSeeds = async (r: Resort) => {
      const { doc } = await run(
        r,
        plan,
        'refresh',
        '2026-01-10T13:00:00Z',
        'managed',
      );
      return Object.fromEntries(
        doc!.points.map((p) => [p.id, p.managed!.seed]),
      );
    };

    // Measured at the base: the summit keeps its natural snow.
    const atBase = resort('seed-at-base');
    await run(atBase, plan, 'initialize', '2026-01-10T06:00:00Z', 'natural', {
      baseDepthCm: 50,
      baseDepthLocation: 'base',
    });
    assert.deepEqual(await seeds(atBase.id), ['base']);
    assert.deepEqual(await managedSeeds(atBase), {
      base: { reportedCm: 50, depthCm: 50, naturalCm: 20 },
      summit: null,
    });

    // A resort-wide figure, at a resort that makes no snow at its summit.
    const lowerOnly = resort('seed-lower-only');
    await run(
      lowerOnly,
      plan,
      'initialize',
      '2026-01-10T06:00:00Z',
      'natural',
      {
        baseDepthCm: 50,
        snowmakingSeason: { from: '11-01', to: '03-31', points: ['base'] },
      },
    );
    assert.deepEqual(await seeds(lowerOnly.id), ['base']);

    // The natural snow already reaches the report: nothing to add anywhere.
    const deep = resort('seed-natural-enough');
    await run(deep, plan, 'initialize', '2026-01-10T06:00:00Z', 'natural', {
      baseDepthCm: 21,
    });
    assert.deepEqual(await seeds(deep.id), []);
    // No point needed a seed, yet the resort reported its base: refreshes
    // still default to managed.
    assert.equal(
      await queue.hasSeededLineage(deep.id, '2025/26', deep.configVersion),
      true,
    );
  });

  test('a base-depth reading marked reset restarts the managed chain from a seed of its depth', async () => {
    const r = resort('recovery-reset');
    const plan: Plan = {
      BASE: { cm: 0, cmPerTechHour: 3.4 },
      SUMMIT: { cm: 0, cmPerTechHour: 3.4 },
    };
    // The chain starts at 10 Jan 00:00 UTC, unseeded.
    await run(r, plan, 'initialize', '2026-01-10T06:00:00Z');
    const reading = (
      key: string,
      validFrom: string,
      depthCm: number,
      reset?: boolean,
    ) => ({
      kind: 'base_depth' as const,
      key,
      skiDay: validFrom.slice(0, 10),
      status: 'reported' as const,
      depthCm,
      ...(reset ? { reset } : {}),
      location: 'resort' as const,
      validFrom,
      observedAt: validFrom,
      source: 'human' as const,
    });
    await storeBatch(r, {
      idempotencyKey: 'it/recovery-reset/1',
      through: '2026-01-12T12:00:00Z',
      observations: [
        reading('it/reset/plain', '2026-01-11T12:00:00Z', 60),
        reading('it/reset/first', '2026-01-12T12:00:00Z', 25, true),
      ],
    });
    const resetSeeds = () =>
      db.withClient(async (c) => {
        const { rows } = await c.query<{ n: string }>(
          `SELECT count(*) AS n FROM state_checkpoints
           WHERE resort_id = $1 AND scenario = 'seed' AND inputs_hash LIKE 'reset:%'`,
          [r.id],
        );
        return Number(rows[0]!.n);
      });

    // The reset is compared at the end of its UTC day; the chain starts
    // again there, and the reading before it is not applied or listed.
    const later = await run(
      r,
      plan,
      'refresh',
      '2026-01-14T06:00:00Z',
      'managed',
    );
    for (const p of later.doc!.points) {
      assert.equal(p.managed!.appliedFrom, '2026-01-13T00:00:00.000Z');
      assert.deepEqual(p.managed!.reset, {
        observationKey: 'it/reset/first',
        at: '2026-01-13T00:00:00.000Z',
        reportedCm: 25,
        depthCm: 23.8,
      });
      assert.equal(p.managed!.seed, null);
      assert.deepEqual(p.managed!.baseDepth, []);
      assert.deepEqual(p.managed!.unappliedBaseDepth, []);
    }
    assert.equal(await resetSeeds(), 2);

    // A later refresh reuses the saved seed.
    await run(r, plan, 'refresh', '2026-01-14T07:00:00Z', 'managed');
    assert.equal(await resetSeeds(), 2);

    // A reset on the target's own UTC day applies at the target, the same
    // day it is reported.
    await storeBatch(r, {
      idempotencyKey: 'it/recovery-reset/2',
      through: '2026-01-14T08:00:00Z',
      observations: [
        reading('it/reset/second', '2026-01-14T08:00:00Z', 40, true),
      ],
    });
    const sameDay = await run(
      r,
      plan,
      'refresh',
      '2026-01-14T18:00:00Z',
      'managed',
    );
    const second = sameDay.doc!.points[0]!.managed!;
    assert.equal(second.appliedFrom, '2026-01-14T00:00:00.000Z');
    assert.equal(second.reset!.observationKey, 'it/reset/second');
    assert.equal(second.reset!.at, '2026-01-14T00:00:00.000Z');
    assert.equal(second.reset!.reportedCm, 40);
    assert.ok(Math.abs(second.reset!.depthCm - 40) <= 2);
    assert.equal(await resetSeeds(), 4);
  });
  test('a reset at a seeded lineage start, readings on its day, and amending or dropping the reset', async () => {
    const r = resort('recovery-reset-edges');
    const plan: Plan = {
      BASE: { cm: 0, cmPerTechHour: 3.4 },
      SUMMIT: { cm: 0, cmPerTechHour: 3.4 },
    };
    // Seeded at 30 cm; the chain starts at 10 Jan 00:00 UTC.
    await run(r, plan, 'initialize', '2026-01-10T06:00:00Z', 'natural', {
      baseDepthCm: 30,
    });
    const reading = (
      key: string,
      validFrom: string,
      depthCm: number,
      reset?: boolean,
    ) => ({
      kind: 'base_depth' as const,
      key,
      skiDay: validFrom.slice(0, 10),
      status: 'reported' as const,
      depthCm,
      ...(reset !== undefined ? { reset } : {}),
      location: 'resort' as const,
      validFrom,
      observedAt: validFrom,
      source: 'human' as const,
    });
    // A reset at the lineage start, then a plain reading later that day.
    await storeBatch(r, {
      idempotencyKey: 'it/recovery-reset-edges/1',
      through: '2026-01-10T16:00:00Z',
      observations: [
        reading('it/edges/reset', '2026-01-10T00:00:00Z', 80, true),
        reading('it/edges/after', '2026-01-10T16:00:00Z', 70),
      ],
    });
    const m = async (asOf: string) =>
      (await run(r, plan, 'refresh', asOf, 'managed')).doc!.points[0]!.managed!;

    const first = await m('2026-01-10T18:00:00Z');
    assert.equal(first.reset!.observationKey, 'it/edges/reset');
    assert.equal(first.appliedFrom, '2026-01-10T00:00:00.000Z');
    // The reset is at midnight, so the later reading waits a day, as any
    // reading on the chain's first day does.
    assert.deepEqual(
      first.unappliedBaseDepth!.map((u) => [u.observationKey, u.reason]),
      [['it/edges/after', 'no_days_before']],
    );
    // The lineage seed is still the initialize's, not the reset's at the
    // same time (startCheckpoint keys on inputs_hash IS NULL).
    const again = await m('2026-01-10T19:00:00Z');
    assert.deepEqual(again.seed, {
      reportedCm: 30,
      depthCm: 30.6,
      naturalCm: 0,
    });
    const next = await m('2026-01-11T06:00:00Z');
    assert.deepEqual(
      next.baseDepth.map((b) => b.observationKey),
      ['it/edges/after'],
    );

    // Amended to a new depth: a new seed.
    await storeBatch(r, {
      idempotencyKey: 'it/recovery-reset-edges/2',
      through: '2026-01-11T06:00:00Z',
      observations: [
        reading('it/edges/reset', '2026-01-10T00:00:00Z', 40, true),
      ],
    });
    const amended = await m('2026-01-11T07:00:00Z');
    assert.equal(amended.reset!.reportedCm, 40);

    // Un-reset: the chain starts from the lineage seed again, and both
    // readings are answered as ordinary readings.
    await storeBatch(r, {
      idempotencyKey: 'it/recovery-reset-edges/3',
      through: '2026-01-11T07:00:00Z',
      observations: [
        reading('it/edges/reset', '2026-01-10T00:00:00Z', 40, false),
      ],
    });
    const dropped = await m('2026-01-11T08:00:00Z');
    assert.equal(dropped.reset, null);
    assert.equal(dropped.appliedFrom, '2026-01-10T00:00:00.000Z');
    assert.deepEqual(dropped.seed, {
      reportedCm: 30,
      depthCm: 30.6,
      naturalCm: 0,
    });
    assert.deepEqual(
      dropped.unappliedBaseDepth!.map((u) => [u.observationKey, u.reason]),
      [['it/edges/reset', 'at_chain_start']],
    );
    assert.deepEqual(
      dropped.baseDepth.map((b) => b.observationKey),
      ['it/edges/after'],
    );

    // A reset mid-day wins its day: a reading later that day is listed as
    // superseded on the same-day refresh and on the next day's.
    await storeBatch(r, {
      idempotencyKey: 'it/recovery-reset-edges/4',
      through: '2026-01-11T16:00:00Z',
      observations: [
        reading('it/edges/midday', '2026-01-11T08:00:00Z', 50, true),
        reading('it/edges/evening', '2026-01-11T16:00:00Z', 45),
      ],
    });
    for (const asOf of ['2026-01-11T18:00:00Z', '2026-01-12T06:00:00Z']) {
      const sup = await m(asOf);
      assert.equal(sup.reset!.observationKey, 'it/edges/midday');
      assert.deepEqual(
        sup.unappliedBaseDepth!.map((u) => [u.observationKey, u.reason]),
        [['it/edges/evening', 'superseded_by_reset']],
        asOf,
      );
      assert.deepEqual(sup.baseDepth, []);
    }
  });

  test('a freshly seeded resort predicts snowmaking from what was seen, not from its empty record', async () => {
    const r = resort('recovery-sighting');
    const plan: Plan = {
      BASE: { cm: 0, cmPerTechHour: 3.4 },
      SUMMIT: { cm: 0, cmPerTechHour: 3.4 },
    };
    await run(r, plan, 'initialize', '2026-01-10T06:00:00Z', 'natural', {
      baseDepthCm: 25,
    });
    const predicted = async (asOf: string) =>
      (
        await run(r, plan, 'refresh', asOf, 'managed', {
          snowmakingForecast: 'predicted',
        })
      ).doc!.points[0]!.managed!.forecast.snowmaking;

    // Nothing seen: the record is too short to say, never "none lately".
    const before = await predicted('2026-01-10T07:00:00Z');
    assert.equal(before.reason, 'short_history');
    assert.equal(before.utilisation, null);

    await storeBatch(r, {
      idempotencyKey: 'it/recovery-sighting/1',
      through: '2026-01-10T12:00:00Z',
      observations: [
        {
          kind: 'snowmaking',
          key: 'it/sighting/1',
          skiDay: '2026-01-10',
          status: 'observed',
          location: 'resort',
          validFrom: '2026-01-10T12:00:00Z',
          observedAt: '2026-01-10T12:00:00Z',
          source: 'human',
        },
      ],
    });
    const after = await predicted('2026-01-10T13:00:00Z');
    assert.equal(after.reason, 'seen_recently');
    assert.equal(after.sighting!.observationKey, 'it/sighting/1');
    assert.equal(after.sighting!.status, 'observed');
  });

  test('a point left out of the snowmaking season gets no machine snow from resort-wide sightings, and none predicted', async () => {
    const r = resort('recovery-lower-only');
    const plan: Plan = {
      BASE: { cm: 0, cmPerTechHour: 3.4 },
      SUMMIT: { cm: 0, cmPerTechHour: 3.4 },
    };
    const snowmakingSeason = {
      from: '11-01',
      to: '03-31',
      points: ['base'],
    };
    await run(r, plan, 'initialize', '2026-01-10T06:00:00Z', 'natural', {
      baseDepthCm: 25,
      snowmakingSeason,
    });
    await storeBatch(r, {
      idempotencyKey: 'it/recovery-lower-only/1',
      through: '2026-01-11T12:00:00Z',
      observations: [
        {
          kind: 'snowmaking',
          key: 'it/lower-only/guns',
          skiDay: '2026-01-10',
          status: 'observed',
          location: 'resort',
          validFrom: '2026-01-10T02:00:00Z',
          validTo: '2026-01-10T12:00:00Z',
          observedAt: '2026-01-10T12:00:00Z',
          source: 'human',
        },
      ],
    });
    const { doc } = await run(
      r,
      plan,
      'refresh',
      '2026-01-11T13:00:00Z',
      'managed',
      { snowmakingForecast: 'predicted', snowmakingSeason },
    );
    const [base, summit] = doc!.points;
    assert.ok(base!.managed!.technicalSnow.length > 0);
    assert.equal(base!.managed!.forecast.snowmaking.reason, 'seen_recently');
    assert.deepEqual(summit!.managed!.technicalSnow, []);
    assert.equal(summit!.managed!.seed, null);
    assert.equal(summit!.managed!.forecast.snowmaking.reason, 'no_snowmaking');
    assert.deepEqual(summit!.managed!.forecast.snowmaking.nights, []);
  });
});
