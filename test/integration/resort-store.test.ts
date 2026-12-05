import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';

// Resorts added through POST /v1/resorts, against real Postgres: the insert,
// the ON CONFLICT branch, the jsonb round trip and the reload at startup.
// The service is built in-process (buildServer, worker off) on its own
// scratch database in the stack's Postgres, so a resort can be created here
// without touching the service's data. Talks to no running service.

const DB = `groomrs_snow_model_it_resorts_${Date.now().toString(36)}`;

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
const { buildServer } = await import('../../src/server.ts');
const { loadConfig } = await import('../../src/config.ts');
const { createApiKey } = await import('../../src/api/keys.ts');
const { dbResortStore, listStoredResorts } =
  await import('../../src/resorts/store.ts');

const dataDir = await mkdtemp(join(tmpdir(), 'snow-model-resorts-'));
const config = {
  ...loadConfig(),
  dataDir,
  databaseUrl: undefined,
  autoMigrate: true,
  workerEnabled: false,
  // Not needed here; buildServer only logs that it can't run it.
  snowpackBin: '/bin/false',
};

const resort = {
  id: 'it-store-us',
  name: 'Store Test',
  location: {
    country: 'US',
    region: 'Vermont',
    latitude: 44.53,
    longitude: -72.78,
    timezone: 'America/New_York',
  },
  hemisphere: 'north',
  elevationsM: { base: 400, summit: 1300 },
  season: { typicalOpening: '11-20', typicalClosing: '04-15', spinupDays: 60 },
  weather: { provider: 'open-meteo', model: 'ecmwf_ifs025' },
  sources: ['https://example.com/store-test'],
} as const;

let adminKey: { id: string; key: string };

before(async () => {
  // buildServer creates the database (ensureDatabaseExists) and migrates it.
  const app = await buildServer(config);
  await app.close();
  adminKey = await createApiKey({
    name: 'resort store test',
    email: 'tests@groomrs.invalid',
    canAddResorts: true,
  });
});

after(async () => {
  await db.closePool();
  await admin(`DROP DATABASE IF EXISTS ${DB}`);
  await rm(dataDir, { recursive: true, force: true });
});

async function withServer<T>(
  fn: (app: Awaited<ReturnType<typeof buildServer>>) => Promise<T>,
): Promise<T> {
  const app = await buildServer(config);
  try {
    await app.ready();
    return await fn(app);
  } finally {
    // onClose closes the pool; the next getPool() opens a new one.
    await app.close();
  }
}

const auth = () => ({ authorization: `Bearer ${adminKey.key}` });

test('a resort is stored, reloads at startup with the same configVersion, and is never replaced', async () => {
  const created = await withServer(async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/resorts',
      headers: auth(),
      payload: resort,
    });
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { configVersion: string; points: unknown[] };
  });

  // The row as Postgres holds it: jsonb, attributed to the key.
  const rows = await db
    .getPool()
    .query('SELECT config, created_by FROM resorts WHERE id = $1', [resort.id]);
  assert.equal(rows.rows[0].created_by, adminKey.id);
  assert.deepEqual(rows.rows[0].config, resort);
  assert.deepEqual(
    (await listStoredResorts()).map((r) => r.id),
    [resort.id],
  );

  // A fresh process loads it from the table, versioned identically.
  await withServer(async (app) => {
    const got = await app.inject({
      url: `/v1/resorts/${resort.id}`,
      headers: auth(),
    });
    assert.equal(got.statusCode, 200);
    assert.deepEqual(got.json(), created);
    const retry = await app.inject({
      method: 'POST',
      url: '/v1/resorts',
      headers: auth(),
      payload: resort,
    });
    assert.equal(retry.statusCode, 200);
    const changed = await app.inject({
      method: 'POST',
      url: '/v1/resorts',
      headers: auth(),
      payload: { ...resort, name: 'Renamed' },
    });
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().error, 'resort_exists');
  });

  // The store's conflict branch: nothing inserted, the stored config back.
  const stored = await dbResortStore.insert(
    { ...resort, name: 'Renamed', sources: [] },
    adminKey.id,
  );
  assert.deepEqual(stored, resort);
  const after = await db
    .getPool()
    .query("SELECT config->>'name' AS name FROM resorts WHERE id = $1", [
      resort.id,
    ]);
  assert.equal(after.rows[0].name, 'Store Test');
  assert.equal(
    await dbResortStore.insert(
      { ...resort, id: 'it-store-2-us', sources: [] },
      null,
    ),
    null,
  );
});
