import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { parse as parseYaml } from 'yaml';
import { registerAuth } from '../../src/api/auth.ts';
import type { Caller } from '../../src/api/keys.ts';
import { registerRoutes } from '../../src/api/routes.ts';
import { loadConfig } from '../../src/config.ts';
import { ROOT } from '../../src/paths.ts';
import type { ResortConfig } from '../../src/resorts/registry.ts';
import { ResortRegistry } from '../../src/resorts/registry.ts';
import type { OpenMeteoClient } from '../../src/weather/open-meteo.ts';

// POST /v1/resorts with stand-ins for the key lookup and the resorts table,
// so it runs with no database.

const KEYS: Record<string, Caller> = {
  admin: { id: 'k-admin', name: 'Admin', email: 'a@x.io', canAddResorts: true },
  boxel: {
    id: 'k-boxel',
    name: 'Boxel',
    email: 'b@x.io',
    canAddResorts: false,
  },
};

const resort = {
  id: 'test-resort-us',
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
  sources: ['https://example.com/test'],
};

async function app(stored = new Map<string, unknown>()) {
  const registry = ResortRegistry.load(join(ROOT, 'config', 'resorts'), 'ini');
  const inserts: Array<{ config: ResortConfig; createdBy: string | null }> = [];
  const a = Fastify();
  registerAuth(a, {
    findCaller: async (key) => KEYS[key] ?? null,
    touch: async () => {},
  });
  await registerRoutes(a, {
    config: loadConfig({}),
    registry,
    openMeteo: {} as OpenMeteoClient,
    snowpackVersion: null,
    onJobCreated: () => {},
    resortStore: {
      async insert(config, createdBy) {
        if (stored.has(config.id)) return stored.get(config.id);
        stored.set(config.id, config);
        inserts.push({ config, createdBy });
        return null;
      },
    },
  });
  await a.ready();
  const post = (body: unknown, key = 'admin') =>
    a.inject({
      method: 'POST',
      url: '/v1/resorts',
      headers: { authorization: `Bearer ${key}` },
      payload: body as object,
    });
  return { a, post, registry, inserts, stored };
}

test('a key without can_add_resorts gets 403 and stores nothing', async () => {
  const { post, inserts, registry } = await app();
  const res = await post(resort, 'boxel');
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().error, 'forbidden');
  assert.equal(inserts.length, 0);
  assert.equal(registry.get(resort.id), undefined);
});

test('an invalid config gets the standard 400', async () => {
  const { post, inserts } = await app();
  const res = await post({
    ...resort,
    elevationsM: { base: 500, summit: 100 },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error, 'bad_request');
  assert.match(res.json().message, /summit must be above base/);
  const missing = await post({ ...resort, weather: undefined });
  assert.equal(missing.statusCode, 400);
  assert.match(missing.json().message, /weather/);
  assert.equal((await post([resort])).statusCode, 400);
  assert.equal(inserts.length, 0);
});

test('a new resort is created, stored and usable at once', async () => {
  const { a, post, inserts, registry } = await app();
  const res = await post(resort);
  assert.equal(res.statusCode, 201);
  assert.equal(res.headers.location, '/v1/resorts/test-resort-us');
  assert.deepEqual(inserts, [
    { config: { ...resort, hemisphere: 'north' }, createdBy: 'k-admin' },
  ]);
  assert.equal(
    registry.get(resort.id)?.configVersion,
    res.json().configVersion,
  );
  const got = await a.inject({
    url: '/v1/resorts/test-resort-us',
    headers: { authorization: 'Bearer boxel' },
  });
  assert.equal(got.statusCode, 200);
  assert.deepEqual(res.json(), got.json());
  assert.deepEqual(
    res.json().points.map((p: { id: string }) => p.id),
    ['base', 'summit'],
  );
  const list = await a.inject({
    url: '/v1/resorts',
    headers: { authorization: 'Bearer boxel' },
  });
  assert.ok(
    list.json().resorts.some((r: { id: string }) => r.id === resort.id),
  );
});

test('the same config again is an idempotent 200, a different one a 409', async () => {
  const { post, inserts } = await app();
  const created = await post(resort);
  assert.equal(created.statusCode, 201);
  // Key order doesn't matter; the config is the same.
  const { sources, ...rest } = resort;
  const retry = await post({ sources, ...rest });
  assert.equal(retry.statusCode, 200);
  assert.deepEqual(retry.json(), created.json());
  const changed = await post({ ...resort, name: 'Renamed' });
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.json().error, 'resort_exists');
  assert.equal(
    changed.json().details.configVersion,
    created.json().configVersion,
  );
  assert.equal(inserts.length, 1);
});

test('a seed resort is never replaced', async () => {
  const { post, inserts } = await app();
  const vail = parseYaml(
    readFileSync(join(ROOT, 'config', 'resorts', 'vail-co.yaml'), 'utf8'),
  ) as Record<string, unknown>;
  const same = await post(vail);
  assert.equal(same.statusCode, 200);
  assert.equal(same.json().id, 'vail-co');
  const changed = await post({ ...vail, name: 'Not Vail' });
  assert.equal(changed.statusCode, 409);
  assert.equal(inserts.length, 0);
});

test('a row stored by someone else answers by its config', async () => {
  const stored = new Map<string, unknown>([[resort.id, resort]]);
  const { post, registry } = await app(stored);
  const same = await post(resort);
  assert.equal(same.statusCode, 200);
  assert.ok(registry.get(resort.id));
  const other = await app(new Map([[resort.id, { ...resort, name: 'Other' }]]));
  const conflict = await other.post(resort);
  assert.equal(conflict.statusCode, 409);
  assert.equal(other.registry.get(resort.id)?.name, 'Other');
});
