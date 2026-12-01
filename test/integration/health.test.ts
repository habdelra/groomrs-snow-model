import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { API_KEY, api, requireStack } from '../helpers/api.ts';

before(() => requireStack());

test('health reports SNOWPACK, Open-Meteo and the migrated database', async () => {
  const { status, body } = await api<{
    ok: boolean;
    snowpackVersion: string;
    openMeteo: { reachable: boolean };
    database: { reachable: boolean; migrationHead: string | null };
  }>('/health');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.snowpackVersion, '3.7.0');
  assert.equal(body.openMeteo.reachable, true);
  assert.equal(body.database.reachable, true);
  assert.match(body.database.migrationHead ?? '', /^\d+_[a-z0-9-]+$/);
});

test('the contract schema is published', async () => {
  const { status, body } = await api<{
    schemaVersion: string;
    resultDocument: object;
  }>('/v1/schema');
  assert.equal(status, 200);
  assert.equal(body.schemaVersion, 'groomrs-snow-model/v1');
  assert.ok(body.resultDocument);
});

test('a request without the API key is refused when the stack has keys', async (t) => {
  if (!API_KEY) return t.skip('SNOW_MODEL_API_KEYS is not set');
  const missing = await api<{ error: string }>('/v1/resorts', { auth: false });
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error, 'unauthorized');
  const live = await api('/health/live', { auth: false });
  assert.equal(live.status, 200);
});
