import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { ROOT } from '../../src/paths.ts';
import {
  api,
  dbQuery,
  issueKey,
  requireStack,
  revokeKey,
} from '../helpers/api.ts';

const SEEDS = ['blue-mountain-pa', 'el-colorado-cl', 'vail-co'];

let admin: { id: string; key: string };
let plain: { id: string; key: string };

before(async () => {
  await requireStack();
  admin = await issueKey({ canAddResorts: true });
  plain = await issueKey({ canAddResorts: false });
});

after(async () => {
  for (const k of [admin, plain]) if (k) await revokeKey(k.id);
});

interface ResortView {
  id: string;
  hemisphere: string;
  points: Array<{ id: string; elevationM: number }>;
  configVersion: string;
}

// A stack's database may also hold resorts added through POST /v1/resorts,
// so only the seeds are pinned down.
test('lists the seed resorts with their model points', async () => {
  const { status, body } = await api<{ resorts: ResortView[] }>('/v1/resorts');
  assert.equal(status, 200);
  const points = Object.fromEntries(
    body.resorts
      .filter((r) => SEEDS.includes(r.id))
      .map((r) => [r.id, r.points.map((p) => p.id)]),
  );
  assert.deepEqual(points, {
    'blue-mountain-pa': ['base', 'summit'],
    'el-colorado-cl': ['base', 'mid', 'summit'],
    'vail-co': ['base', 'mid', 'summit'],
  });
  for (const r of body.resorts) assert.match(r.configVersion, /^[0-9a-f]{12}$/);
});

test('a single resort, and a 404 for an unknown one', async () => {
  const vail = await api<ResortView>('/v1/resorts/vail-co');
  assert.equal(vail.status, 200);
  assert.equal(vail.body.hemisphere, 'north');
  assert.deepEqual(
    vail.body.points.map((p) => p.elevationM),
    [2475, 3001, 3527],
  );
  assert.equal((await api('/v1/resorts/nowhere')).status, 404);
});

// POST /v1/resorts end to end, without creating a resort: there is no way to
// delete one, and a test resort would show in GET /v1/resorts for every
// client of a long-lived stack. Creation (201) is covered by
// resort-store.test.ts on a scratch database, and test/unit/add-resort.test.ts.
test('adding a resort needs can_add_resorts, a valid config and never replaces one', async () => {
  const vail = parseYaml(
    readFileSync(join(ROOT, 'config', 'resorts', 'vail-co.yaml'), 'utf8'),
  ) as Record<string, unknown>;

  const forbidden = await api<{ error: string }>('/v1/resorts', {
    method: 'POST',
    body: vail,
    key: plain.key,
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error, 'forbidden');

  const invalid = await api<{ error: string; message: string }>('/v1/resorts', {
    method: 'POST',
    body: { ...vail, id: 'it-invalid', hemisphere: 'east' },
    key: admin.key,
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, 'bad_request');
  assert.match(invalid.body.message, /hemisphere/);

  // Vail's own config is an idempotent retry of the seed.
  const same = await api<ResortView>('/v1/resorts', {
    method: 'POST',
    body: vail,
    key: admin.key,
  });
  assert.equal(same.status, 200);
  assert.equal(same.headers.get('location'), '/v1/resorts/vail-co');
  assert.deepEqual(same.body, (await api('/v1/resorts/vail-co')).body);

  const changed = await api<{ error: string }>('/v1/resorts', {
    method: 'POST',
    body: { ...vail, name: 'Not Vail' },
    key: admin.key,
  });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error, 'resort_exists');

  const rows = await dbQuery(
    "SELECT id FROM resorts WHERE id IN ('vail-co', 'it-invalid')",
  );
  assert.deepEqual(rows, []);
});
