import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { ROOT } from '../../src/paths.ts';
import {
  modelPoints,
  parseResort,
  resortFromConfig,
  ResortRegistry,
} from '../../src/resorts/registry.ts';
import { readIniTemplate } from '../../src/snowpack/config.ts';

test('point count follows vertical drop', () => {
  assert.deepEqual(
    modelPoints(1000, 1250).map((p) => p.id),
    ['mid'],
  );
  assert.deepEqual(
    modelPoints(140, 470).map((p) => p.id),
    ['base', 'summit'],
  );
  assert.deepEqual(modelPoints(2475, 3527), [
    { id: 'base', elevationM: 2475 },
    { id: 'mid', elevationM: 3001 },
    { id: 'summit', elevationM: 3527 },
  ]);
});

test('seed resorts load with the expected points', () => {
  const registry = ResortRegistry.load(
    join(ROOT, 'config', 'resorts'),
    readIniTemplate(),
  );
  const counts = Object.fromEntries(
    registry.all().map((r) => [r.id, r.points.length]),
  );
  assert.deepEqual(counts, {
    'blue-mountain-pa': 2,
    'el-colorado-cl': 3,
    'vail-co': 3,
  });
  assert.equal(registry.get('el-colorado-cl')?.hemisphere, 'south');
});

const yaml = `
id: test-resort
name: Test
location: { country: US, region: X, latitude: 40, longitude: -75, timezone: America/New_York }
hemisphere: north
elevationsM: { base: 100, summit: 500 }
season: { typicalOpening: '12-01', typicalClosing: '03-31', spinupDays: 60 }
weather: { provider: open-meteo, model: ecmwf_ifs025 }
`;

test('configVersion changes with the config and with the ini template', () => {
  const a = parseResort(yaml, 'ini-a');
  assert.equal(parseResort(yaml, 'ini-a').configVersion, a.configVersion);
  assert.notEqual(parseResort(yaml, 'ini-b').configVersion, a.configVersion);
  assert.notEqual(
    parseResort(yaml.replace('summit: 500', 'summit: 600'), 'ini-a')
      .configVersion,
    a.configVersion,
  );
});

test('invalid configs are rejected', () => {
  assert.throws(() => parseResort(yaml.replace('summit: 500', 'summit: 50')));
  assert.throws(() =>
    parseResort(yaml.replace('hemisphere: north', 'hemisphere: east')),
  );
});

const json = {
  id: 'test-resort',
  name: 'Test',
  location: {
    country: 'US',
    region: 'X',
    latitude: 40,
    longitude: -75,
    timezone: 'America/New_York',
  },
  hemisphere: 'north',
  elevationsM: { base: 100, summit: 500 },
  season: { typicalOpening: '12-01', typicalClosing: '03-31', spinupDays: 60 },
  weather: { provider: 'open-meteo', model: 'ecmwf_ifs025' },
};

// Key order shuffled at every depth, as jsonb hands a stored config back.
const shuffled = {
  weather: { model: 'ecmwf_ifs025', provider: 'open-meteo' },
  season: { spinupDays: 60, typicalClosing: '03-31', typicalOpening: '12-01' },
  elevationsM: { summit: 500, base: 100 },
  hemisphere: 'north',
  location: {
    timezone: 'America/New_York',
    longitude: -75,
    latitude: 40,
    region: 'X',
    country: 'US',
  },
  name: 'Test',
  id: 'test-resort',
};

test('a config gives the same configVersion from YAML, JSON or jsonb', () => {
  const fromYaml = parseResort(yaml, 'ini-a');
  assert.equal(
    resortFromConfig(json, 'ini-a').configVersion,
    fromYaml.configVersion,
  );
  assert.equal(
    resortFromConfig(shuffled, 'ini-a').configVersion,
    fromYaml.configVersion,
  );
  const registry = new ResortRegistry([], 'ini-a');
  assert.equal(registry.build(shuffled).configVersion, fromYaml.configVersion);
});

test('stored resorts load beside the seeds and version like them', () => {
  const ini = readIniTemplate();
  const registry = ResortRegistry.load(join(ROOT, 'config', 'resorts'), ini, [
    { id: 'test-resort', config: shuffled },
  ]);
  assert.deepEqual(
    registry.all().map((r) => r.id),
    ['blue-mountain-pa', 'el-colorado-cl', 'test-resort', 'vail-co'],
  );
  assert.equal(
    registry.get('test-resort')?.configVersion,
    parseResort(yaml, ini).configVersion,
  );
  assert.deepEqual(
    registry.get('test-resort')?.points.map((p) => p.id),
    ['base', 'summit'],
  );
});

test('a stored resort clashing with a seed, or misfiled, stops the load', () => {
  const dir = join(ROOT, 'config', 'resorts');
  assert.throws(
    () =>
      ResortRegistry.load(dir, '', [
        { id: 'vail-co', config: { ...json, id: 'vail-co' } },
      ]),
    /both in config\/resorts and in the resorts table/,
  );
  assert.throws(
    () => ResortRegistry.load(dir, '', [{ id: 'other', config: json }]),
    /holds a config for test-resort/,
  );
  assert.throws(() =>
    ResortRegistry.load(dir, '', [
      { id: 'test-resort', config: { ...json, hemisphere: 'east' } },
    ]),
  );
});

test('add makes a resort available at once and never replaces one', () => {
  const registry = new ResortRegistry([], 'ini-a');
  const resort = registry.build(json);
  registry.add(resort);
  assert.equal(registry.get('test-resort'), resort);
  assert.deepEqual(
    registry.all().map((r) => r.id),
    ['test-resort'],
  );
  assert.throws(
    () => registry.add(registry.build({ ...json, name: 'Other' })),
    /duplicate resort id test-resort/,
  );
  assert.equal(registry.get('test-resort')?.name, 'Test');
});

test('strings that reach paths, SMET headers or Intl are checked', () => {
  const rejects = (patch: (c: typeof json) => unknown, field: RegExp) =>
    assert.throws(() => resortFromConfig(patch(structuredClone(json))), field);
  for (const model of [
    '../../states/vail-co',
    'ecmwf/ifs025',
    '..',
    '',
    'ECMWF',
  ])
    rejects((c) => ({ ...c, weather: { ...c.weather, model } }), /model/);
  for (const name of ['Vail\nnSnowLayerData = 3', 'Vail\r', 'a\tb', ''])
    rejects((c) => ({ ...c, name }), /name/);
  rejects(
    (c) => ({ ...c, location: { ...c.location, region: 'X\n[DATA]' } }),
    /region/,
  );
  for (const timezone of ['Not/AZone', 'America/Nowhere', ''])
    rejects(
      (c) => ({ ...c, location: { ...c.location, timezone } }),
      /timezone/,
    );
  // Real values still pass.
  const ok = resortFromConfig({
    ...json,
    name: 'Les 2 Alpes – Vénosc',
    location: { ...json.location, timezone: 'America/Argentina/Mendoza' },
    weather: { ...json.weather, model: 'gfs_seamless' },
  });
  assert.equal(ok.weather.model, 'gfs_seamless');
});

test('the seeds keep their configVersions under the tightened schema', () => {
  // Pinned when the schema was tightened; refinements must not change the
  // parsed output that configVersion hashes. Editing a seed or the ini
  // template changes these on purpose: update them, and re-initialize.
  const registry = ResortRegistry.load(
    join(ROOT, 'config', 'resorts'),
    readIniTemplate(),
  );
  assert.deepEqual(
    Object.fromEntries(registry.all().map((r) => [r.id, r.configVersion])),
    {
      'blue-mountain-pa': '3dbb0ac32889',
      'el-colorado-cl': '0db9d8232d26',
      'vail-co': '793ded04f3cd',
    },
  );
});
