// Job claims across worker slots: jobs of different resorts run side by side,
// two jobs of one resort never do, even when several slots claim at once. It
// creates and drops its own scratch database, so it never touches the
// service's jobs.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';

const DB = `groomrs_snow_model_claims_${Date.now().toString(36)}`;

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

before(async () => {
  await admin(`CREATE DATABASE ${DB}`);
  await db.migrateToLatest();
});

after(async () => {
  await db.closePool();
  await admin(`DROP DATABASE IF EXISTS ${DB}`);
});

let n = 0;
async function job(resortId: string) {
  const { job } = await queue.createJob({
    kind: 'refresh',
    resortId,
    season: '2026/27',
    idempotencyKey: `claims-${resortId}-${n++}`,
    request: { asOf: '2026-12-06T00:00:00.000Z' } as never,
  });
  return job;
}

async function clear() {
  await db.getPool().query('DELETE FROM jobs');
}

test('two resorts run side by side; a resort’s second job waits for its first', async () => {
  await clear();
  const a1 = await job('a');
  const a2 = await job('a');
  const b1 = await job('b');
  assert.equal((await queue.claimNext(60))?.id, a1.id);
  assert.equal((await queue.claimNext(60))?.id, b1.id, 'a2 is skipped');
  assert.equal(await queue.claimNext(60), undefined, 'a2 waits for a1');
  await queue.finishJob(a1.id, 'complete', {});
  assert.equal((await queue.claimNext(60))?.id, a2.id);
});

test('a lapsed lease frees its resort', async () => {
  await clear();
  const a1 = await job('a');
  const a2 = await job('a');
  assert.equal((await queue.claimNext(60))?.id, a1.id);
  assert.equal(await queue.claimNext(60), undefined);
  await db
    .getPool()
    .query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [a1.id],
    );
  assert.equal(
    (await queue.claimNext(60))?.id,
    a1.id,
    'the oldest job, resumed',
  );
  assert.equal(await queue.claimNext(60), undefined, 'a2 still waits');
  void a2;
});

test('a resort this process is running is never claimed again, even with its lease lapsed', async () => {
  await clear();
  const a1 = await job('a');
  const b1 = await job('b');
  assert.equal((await queue.claimNext(60))?.id, a1.id);
  await db
    .getPool()
    .query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [a1.id],
    );
  assert.equal(
    (await queue.claimNext(60, ['a']))?.id,
    b1.id,
    'the lapsed a1 is still running here, so the slot takes b',
  );
  assert.equal(await queue.claimNext(60, ['a', 'b']), undefined);
  assert.equal(
    (await queue.claimNext(60))?.id,
    a1.id,
    'another process may resume it',
  );
});

test('slots claiming at once never take two jobs of one resort', async () => {
  await clear();
  for (const r of ['a', 'a', 'a', 'b', 'b', 'c']) await job(r);
  const claimed = await Promise.all(
    Array.from({ length: 6 }, () => queue.claimNext(60)),
  );
  const resorts = claimed
    .filter((j) => j !== undefined)
    .map((j) => j.resortId)
    .sort();
  assert.deepEqual(resorts, ['a', 'b', 'c']);
});
