import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config.ts';
import { parseResort } from '../../src/resorts/registry.ts';
import { readIniTemplate } from '../../src/snowpack/config.ts';
import {
  SEED_AIR_TEMP_C,
  SEED_SETTLE_HOURS,
  buildSeed,
  seedMaxHours,
  seedWeather,
  shiftSno,
} from '../../src/snowpack/seed.ts';
import type { OpenMeteoClient } from '../../src/weather/open-meteo.ts';

const FAKE_SNOWPACK = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'helpers',
  'fake-snowpack.ts',
);

const resort = parseResort(`
id: test-resort
name: Test
location: { country: US, region: X, latitude: 43.11, longitude: -72.91, timezone: America/New_York }
hemisphere: north
elevationsM: { base: 571, summit: 600 }
season: { typicalOpening: '11-26', typicalClosing: '04-13', spinupDays: 5 }
weather: { provider: open-meteo, model: ecmwf_ifs025 }
`);
const point = resort.points[0]!;
const at = new Date('2026-12-08T00:00:00Z');

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  delete process.env.FAKE_SNOWPACK_PLAN;
});

async function deps() {
  const dataDir = await mkdtemp(join(tmpdir(), 'seed-test-'));
  dirs.push(dataDir);
  return {
    config: { ...loadConfig({}), dataDir, snowpackBin: FAKE_SNOWPACK },
    // The seed never reads real weather.
    openMeteo: {
      hourly: () => {
        throw new Error('the seed asked for real weather');
      },
    } as unknown as OpenMeteoClient,
    iniTemplate: readIniTemplate(),
  };
}

test('seed weather is steady, dry, calm cold on every hour of the window', () => {
  const hours = seedWeather(new Date('2026-12-07T00:00:00Z'), at);
  assert.equal(hours.length, 25);
  assert.equal(hours[0]!.time, '2026-12-07T00:00:00.000Z');
  assert.equal(hours.at(-1)!.time, at.toISOString());
  for (const h of hours) {
    assert.equal(h.airTempC, SEED_AIR_TEMP_C);
    assert.equal(h.precipitationMm, 0);
    assert.equal(h.snowfallCm, 0);
    assert.equal(h.shortwaveWm2, 0);
  }
});

test('a seed has room for twice the first guess of machine-snow hours', () => {
  assert.equal(seedMaxHours(25), 17);
  assert.equal(seedMaxHours(1), 2);
});

test('a seed searches whole machine-snow hours to the reported depth, apart from the weather', async () => {
  process.env.FAKE_SNOWPACK_PLAN = JSON.stringify({
    MID: { cm: 0, cmPerTechHour: 3.4 },
  });
  const d = await deps();
  const seed = await buildSeed(d, { resort, point, at, depthCm: 25 });
  // 7 hours make 23.8 cm, within 1.5 cm of 25; 8 would make 27.2.
  assert.equal(seed.techHours, 7);
  assert.equal(seed.depthCm, 23.8);
  assert.equal(seed.reportedCm, 25);
  assert.equal(seed.run.met.at(-1)!.time, at.toISOString());

  // The forcing is the synthetic cold, with machine snow ending exactly
  // SEED_SETTLE_HOURS before the seed time.
  const smet = await readFile(
    join(seed.run.runDir, 'input', 'MID.smet'),
    'utf8',
  );
  const rows = smet.split('[DATA]\n')[1]!.trim().split('\n');
  const cols = /^fields\s*=\s*(.+)$/m.exec(smet)![1]!.trim().split(/\s+/);
  const ta = cols.indexOf('TA');
  const tech = cols.indexOf('PSUM_TECH');
  const on = rows.filter((r) => Number(r.trim().split(/\s+/)[tech]) > 0);
  assert.equal(on.length, 7);
  for (const r of rows)
    assert.equal(Number(r.trim().split(/\s+/)[ta]), SEED_AIR_TEMP_C + 273.15);
  const lastOn = new Date(`${on.at(-1)!.split(/\s+/)[0]}Z`).getTime();
  assert.equal(at.getTime() - lastOn, SEED_SETTLE_HOURS * 3_600_000);
});

test('a seed adjusts its first guess by the depth an hour really adds', async () => {
  process.env.FAKE_SNOWPACK_PLAN = JSON.stringify({
    MID: { cm: 0, cmPerTechHour: 3.4 },
  });
  const seed = await buildSeed(await deps(), {
    resort,
    point,
    at,
    depthCm: 100,
  });
  // The guess (33 h, 112.2 cm) overshoots; 29 h make 98.6 cm.
  assert.equal(seed.techHours, 29);
  assert.ok(Math.abs(seed.depthCm - 100) <= 1.5);
});

// A natural state at the seed time: 40 cm, two layers that fell in November.
const naturalSno = `SMET 1.1 ASCII
[HEADER]
station_id       = MID
ProfileDate      = 2026-12-08T00:00:00
HS_Last          = 0.400000
nSoilLayerData   = 0
nSnowLayerData   = 2
fields           = timestamp Layer_Thick  T
[DATA]
2026-11-20T06:15:00     0.250000   268.0
2026-11-28T13:00:00     0.150000   266.0
`;

test('shifting a state moves its profile date and every layer by the same hours', () => {
  const shifted = shiftSno(naturalSno, -30);
  assert.match(shifted, /^ProfileDate\s*=\s*2026-12-06T18:00:00$/m);
  const rows = shifted.split('[DATA]\n')[1]!.trim().split('\n');
  assert.deepEqual(
    rows.map((r) => r.split(/\s+/)[0]),
    ['2026-11-19T00:15:00', '2026-11-27T07:00:00'],
  );
  // Everything but the times is untouched.
  assert.equal(
    shifted.replace(/\d{4}-\d{2}-\d{2}T[\d:]+/g, ''),
    naturalSno.replace(/\d{4}-\d{2}-\d{2}T[\d:]+/g, ''),
  );
});

test('a seed on natural snow adds machine snow only for the gap to the report', async () => {
  process.env.FAKE_SNOWPACK_PLAN = JSON.stringify({
    MID: { cm: 0, cmPerTechHour: 3, onSno: true },
  });
  const seed = await buildSeed(await deps(), {
    resort,
    point,
    at,
    depthCm: 70,
    under: { sno: naturalSno, depthCm: 40 },
  });
  // 30 cm of machine snow on 40 cm of natural snow: 10 hours, not the 23
  // a 70 cm seed from bare ground would take.
  assert.equal(seed.techHours, 10);
  assert.equal(seed.depthCm, 70);
  assert.equal(seed.naturalCm, 40);
  // The run starts from the natural state, moved back to the start of the
  // synthetic window, layers and all.
  const input = await readFile(
    join(seed.run.runDir, 'input', 'MID.sno'),
    'utf8',
  );
  const from = seed.run.forcing[0]!.time;
  assert.equal(
    new Date(`${/^ProfileDate\s*=\s*(\S+)/m.exec(input)![1]}Z`).getTime() -
      at.getTime(),
    -(seedMaxHours(30) + SEED_SETTLE_HOURS) * 3_600_000,
  );
  assert.ok(new Date(from).getTime() <= at.getTime());
  assert.match(input, /^nSnowLayerData\s*=\s*2$/m);
});
