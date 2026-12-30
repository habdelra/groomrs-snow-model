import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config.ts';
import { parseResort } from '../../src/resorts/registry.ts';
import {
  divergenceRestart,
  notModelledColumn,
} from '../../src/snowpack/column.ts';
import { bareGroundSno, readIniTemplate } from '../../src/snowpack/config.ts';
import { parseMet } from '../../src/snowpack/parse.ts';
import {
  ModelDivergedError,
  runPointResilient,
} from '../../src/snowpack/point-run.ts';
import { computationFailure } from '../../src/snowpack/runner.ts';
import type {
  HourlyWeather,
  OpenMeteoClient,
} from '../../src/weather/open-meteo.ts';
import { fixture } from '../helpers/fixtures.ts';

// test/fixtures/diverged is a real SNOWPACK 3.7.0 failure: Blue Mountain
// summit spun up from 2025-11-30 with ATMOSPHERIC_STABILITY = MO_HOLTSLAG
// (the snowpack-runtime skill's reproducer). A ~1 cm snowpack under dry air
// fails at 2025-12-01T21:15 with "Temperature out of bound". The fake
// SNOWPACK in test/helpers replays it.

const FAKE_SNOWPACK = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'helpers',
  'fake-snowpack.ts',
);
const FAILED_AT = '2025-12-01T21:15:00.000Z';

test('a failed computation is read from the SNOWPACK log', () => {
  const failure = computationFailure(fixture('diverged/bm-summit.stdout.log'));
  assert.ok(failure);
  assert.equal(failure.failedAt?.toISOString(), FAILED_AT);
  assert.equal(
    failure.line,
    '[E] [2025-12-01T21:15:00] [Snowpack.cc:998] Temperature out of bound at beginning of iteration!',
  );
  assert.equal(computationFailure('[i] [] all good'), null);
});

test('a failed run restarts at the last hour before the failing step', () => {
  const met = parseMet(fixture('diverged/bm-summit-partial.smet'));
  // The 21:00 row is already corrupt (surface at −87 °C).
  assert.ok(met.at(-1)!.surfaceTempC! < -80);
  const r = divergenceRestart(
    new Date(FAILED_AT),
    met,
    new Date('2025-11-30T00:00:00Z'),
    0,
  );
  assert.equal(r.at.toISOString(), '2025-12-01T20:00:00.000Z');
  assert.equal(r.snowDepthCm, 1.003);
  // Failing in the first hour restarts at the run's start.
  const start = new Date('2025-12-01T21:00:00Z');
  assert.equal(
    divergenceRestart(new Date(FAILED_AT), met, start, 2).at.getTime(),
    start.getTime(),
  );
});

const resort = parseResort(`
id: test-resort
name: Test
location: { country: US, region: X, latitude: 40.82, longitude: -75.51, timezone: America/New_York }
hemisphere: north
elevationsM: { base: 470, summit: 480 }
season: { typicalOpening: '12-05', typicalClosing: '03-31', spinupDays: 5 }
weather: { provider: open-meteo, model: ecmwf_ifs025 }
`);
const point = resort.points[0]!;
const from = new Date('2025-11-30T00:00:00Z');
const to = new Date('2025-12-03T00:00:00Z');

function weather(start: Date, end: Date): HourlyWeather[] {
  const hours: HourlyWeather[] = [];
  for (let t = start.getTime(); t <= end.getTime(); t += 3_600_000) {
    hours.push({
      time: new Date(t).toISOString(),
      airTempC: -2,
      relativeHumidityPct: 40,
      windSpeedMs: 2,
      windDirectionDeg: 270,
      shortwaveWm2: 0,
      precipitationMm: 0,
      rainMm: 0,
      snowfallCm: 0,
      cloudCoverPct: 0,
      surfacePressureHpa: null,
    });
  }
  return hours;
}

const dataDir = await mkdtemp(join(tmpdir(), 'snow-model-diverge-'));
after(() => rm(dataDir, { recursive: true, force: true }));

const deps = {
  config: {
    ...loadConfig({}),
    dataDir,
    snowpackBin: FAKE_SNOWPACK,
    snowpackTimeoutMs: 30_000,
  },
  openMeteo: {
    hourly: async (_r: unknown, _p: unknown, start: Date, end: Date) => ({
      provider: 'open-meteo' as const,
      model: 'ecmwf_ifs025',
      hours: weather(start, end),
      sources: [],
      retrievedAt: '2025-12-04T00:00:00.000Z',
    }),
  } as unknown as OpenMeteoClient,
  iniTemplate: readIniTemplate(),
};

// The fake starts with snow whenever the .sno has layers; any layer will do.
const thinSno = bareGroundSno(resort, point, from).replace(
  'nSnowLayerData   = 0',
  'nSnowLayerData   = 1',
);

test('a run that fails on a thin snowpack restarts from bare ground and completes', async () => {
  const run = await runPointResilient(deps, {
    resort,
    point,
    from,
    to,
    initialSno: thinSno,
    startDepthCm: 0,
    profileIntervalHours: null,
    onDeepFailure: 'throw',
  });
  assert.deepEqual(run.restarts, [
    {
      at: '2025-12-01T20:00:00.000Z',
      snowDepthCm: 1.003,
      reason: 'model_diverged',
      message:
        '[E] [2025-12-01T21:15:00] [Snowpack.cc:998] Temperature out of bound at beginning of iteration!',
    },
  ]);
  assert.equal(run.startedAt.toISOString(), '2025-12-01T20:00:00.000Z');
  assert.equal(run.failedRuns.length, 1);
  assert.notEqual(run.failedRuns[0]!.run.runId, run.runId);
  // One modelled hour per hour of the window, the failed run's up to 19:00
  // and the restarted run's from 20:00, which starts from bare ground.
  assert.equal(run.met.length, 73);
  assert.equal(run.met[0]!.time, from.toISOString());
  assert.equal(run.met.at(-1)!.time, to.toISOString());
  const at = (t: string) => run.met.find((h) => h.time === t)!.snowDepthCm;
  assert.equal(at('2025-12-01T19:00:00.000Z'), 1.019);
  assert.equal(at('2025-12-01T20:00:00.000Z'), 0);
  assert.equal(run.forcing.length, 73);
  assert.deepEqual(run.fallbacks, []);
});

const LINE =
  '[E] [2025-12-01T21:15:00] [Snowpack.cc:998] Temperature out of bound at beginning of iteration!';

async function withEnv<T>(
  env: Record<string, string>,
  fn: () => Promise<T>,
): Promise<T> {
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
  }
}

const deep = (
  onDeepFailure: 'bare_ground' | 'throw',
  techHours = new Set<string>(),
) =>
  runPointResilient(deps, {
    resort,
    point,
    from,
    to,
    initialSno: thinSno,
    startDepthCm: 20,
    profileIntervalHours: null,
    managed: { groomingHourUtc: null, techHours, techMmPerStep: 1 },
    onDeepFailure,
  });

test('a failure on a deep column is first run again with a shorter step', async () => {
  const run = await withEnv(
    {
      FAKE_SNOWPACK_DEPTH_FACTOR: '20',
      FAKE_SNOWPACK_SUCCESS_CM: '20',
      FAKE_SNOWPACK_SHORT_STEP_WORKS: '1',
    },
    () => deep('throw'),
  );
  assert.deepEqual(run.stepFallbacks, [
    {
      from: from.toISOString(),
      to: to.toISOString(),
      stepMinutes: 5,
      message: LINE,
    },
  ]);
  assert.deepEqual(run.fallbacks, []);
  assert.equal(run.failedRuns.length, 1);
  assert.equal(run.met.length, 73);
  assert.ok(run.met.every((h) => h.snowDepthCm === 20));
});

// The step and stability scheme a run was made with.
async function settings(run: { runDir: string }) {
  const ini = await readFile(join(run.runDir, 'io.ini'), 'utf8');
  const value = (key: string) =>
    new RegExp(`^${key} = (.+)$`, 'm').exec(ini)![1];
  return [
    value('CALCULATION_STEP_LENGTH'),
    value('PSUM::accumulate::period'),
    value('ATMOSPHERIC_STABILITY'),
  ];
}

test('a run with machine snow keeps its step, since PSUM_TECH is an amount per step', async () => {
  for (const hour of [from, to]) {
    const run = await withEnv(
      {
        FAKE_SNOWPACK_DEPTH_FACTOR: '20',
        FAKE_SNOWPACK_SUCCESS_CM: '20',
        FAKE_SNOWPACK_SHORT_STEP_WORKS: '1',
      },
      () => deep('throw', new Set([hour.toISOString()])),
    );
    assert.deepEqual(run.stepFallbacks, []);
    assert.equal(run.fallbacks.length, 1);
    assert.deepEqual(await settings(run), ['15.0', '900', 'NEUTRAL']);
  }
});

test('machine snow outside the span being repeated does not rule out a shorter step', async () => {
  const later = await withEnv(
    {
      FAKE_SNOWPACK_DEPTH_FACTOR: '20',
      FAKE_SNOWPACK_SUCCESS_CM: '20',
      FAKE_SNOWPACK_SHORT_STEP_WORKS: '1',
    },
    () => deep('throw', new Set(['2025-12-03T01:00:00.000Z'])),
  );
  assert.equal(later.stepFallbacks.length, 1);
  assert.deepEqual(later.fallbacks, []);

  // Machine snow before a bare-ground restart, then a deep failure after it.
  const earlier = await withEnv(
    {
      FAKE_SNOWPACK_FAILURES: JSON.stringify([
        { at: '2025-11-30T12:15:00', cm: 2 },
        { at: '2025-12-01T12:15:00', cm: 20, passesWith: 'shorter step' },
      ]),
    },
    () => deep('throw', new Set(['2025-11-30T03:00:00.000Z'])),
  );
  assert.deepEqual(
    earlier.stepFallbacks.map((f) => f.from),
    ['2025-11-30T11:00:00.000Z'],
  );
  assert.deepEqual(earlier.fallbacks, []);
});

test('a bare-ground restart after a shorter step keeps that step', async () => {
  const run = await withEnv(
    {
      FAKE_SNOWPACK_FAILURES: JSON.stringify([
        { at: '2025-11-30T12:15:00', cm: 20, passesWith: 'shorter step' },
        { at: '2025-12-01T12:15:00', cm: 2 },
      ]),
    },
    () => deep('throw'),
  );
  assert.equal(run.stepFallbacks.length, 1);
  assert.deepEqual(
    run.restarts.map((r) => [r.at, r.snowDepthCm]),
    [['2025-12-01T11:00:00.000Z', 2]],
  );
  assert.deepEqual(run.fallbacks, []);
  assert.deepEqual(await settings(run), ['5.0', '300', 'MO_MICHLMAYR']);
});

test('a run gets past both fallbacks and four thin-snow restarts, and gives up on a fifth', async () => {
  const failures = [
    { at: '2025-11-30T06:15:00', cm: 20, passesWith: 'NEUTRAL' },
    ...['11-30T18', '12-01T06', '12-01T18', '12-02T06', '12-02T18'].map(
      (t) => ({ at: `2025-${t}:15:00`, cm: 2 }),
    ),
  ];
  const run = await withEnv(
    { FAKE_SNOWPACK_FAILURES: JSON.stringify(failures.slice(0, 5)) },
    () => deep('bare_ground'),
  );
  assert.equal(run.stepFallbacks.length, 1);
  assert.equal(run.fallbacks.length, 1);
  assert.equal(run.restarts.length, 4);
  assert.equal(run.met.at(-1)!.time, to.toISOString());
  await withEnv({ FAKE_SNOWPACK_FAILURES: JSON.stringify(failures) }, () =>
    assert.rejects(deep('bare_ground'), ModelDivergedError),
  );
});

test('a deep-column failure a shorter step cannot fix is run again with NEUTRAL stability', async () => {
  const run = await withEnv(
    { FAKE_SNOWPACK_DEPTH_FACTOR: '20', FAKE_SNOWPACK_SUCCESS_CM: '20' },
    () => deep('throw'),
  );
  assert.deepEqual(run.fallbacks, [
    {
      from: from.toISOString(),
      to: to.toISOString(),
      stability: 'NEUTRAL',
      message: LINE,
    },
  ]);
  assert.deepEqual(run.restarts, []);
  assert.equal(run.stepFallbacks.length, 1);
  assert.deepEqual(await settings(run), ['5.0', '300', 'NEUTRAL']);
  assert.equal(run.failedRuns.length, 2);
  assert.equal(run.failedRuns[0]!.to.toISOString(), FAILED_AT);
  // The whole span again, from the same state: the column is kept.
  assert.equal(run.startedAt.getTime(), from.getTime());
  assert.equal(run.met.length, 73);
  assert.ok(run.met.every((h) => h.snowDepthCm === 20));
});

test('a deep-column failure in a forecast that no setting can fix is thrown, with everything it tried', async () => {
  await withEnv(
    { FAKE_SNOWPACK_DEPTH_FACTOR: '20', FAKE_SNOWPACK_NEUTRAL_FAILS: '1' },
    () =>
      assert.rejects(deep('throw'), (err: unknown) => {
        assert.ok(err instanceof ModelDivergedError);
        assert.equal(err.startedAt?.getTime(), from.getTime());
        assert.equal(err.stepFallbacks.length, 1);
        assert.equal(err.fallbacks.length, 1);
        assert.equal(err.failedRuns.length, 2);
        assert.deepEqual(err.restarts, []);
        // The refresh keeps the weather and reports the point like this.
        assert.equal(err.partial.forcing.length, 73);
        assert.deepEqual(notModelledColumn(err.line, null), {
          state: 'not_modelled',
          thresholdCm: 5,
          snowDepthCm: null,
          maxSnowDepthCm: null,
          meltedOutAt: null,
          reason: 'model_diverged',
          message: LINE,
        });
        return true;
      }),
  );
});

test('a run that saves state never gives up: it restarts from bare ground as a last resort', async () => {
  const run = await withEnv(
    { FAKE_SNOWPACK_DEPTH_FACTOR: '20', FAKE_SNOWPACK_NEUTRAL_FAILS: '1' },
    () => deep('bare_ground'),
  );
  assert.equal(run.fallbacks.length, 1);
  assert.deepEqual(run.restarts, [
    {
      at: '2025-12-01T20:00:00.000Z',
      snowDepthCm: 20.06,
      reason: 'model_diverged',
      message: LINE,
    },
  ]);
  assert.equal(run.failedRuns.length, 3);
  assert.equal(run.met.at(-1)!.time, to.toISOString());
});
