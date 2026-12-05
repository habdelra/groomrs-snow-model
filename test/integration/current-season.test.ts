import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import {
  api,
  expectComplete,
  requireStack,
  RUN_NONCE,
} from '../helpers/api.ts';

before(() => requireStack());

interface ResortView {
  id: string;
  hemisphere: 'north' | 'south';
  season: { typicalOpening: string; typicalClosing: string };
  points: Array<{ id: string }>;
}

// The resort whose typical season contains today (MM-DD), so the test models a
// season in progress. Outside every season (northern autumn, say) there is
// none. A closed season's melting snowpack is the regime where SNOWPACK can
// diverge on thin snow (snowpack-runtime skill); that is tracked separately
// and is not what this test checks.
function inSeason(resorts: ResortView[], now: Date): ResortView | undefined {
  const md = now.toISOString().slice(5, 10);
  return resorts.find(({ season: { typicalOpening: o, typicalClosing: c } }) =>
    o <= c ? md >= o && md <= c : md >= o || md <= c,
  );
}

function seasonId(r: ResortView, now: Date): string {
  const y = now.getUTCFullYear();
  if (r.hemisphere === 'south') return String(y);
  const start = now.getUTCMonth() >= 6 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

test(
  'the current season through a real forecast, at a resort that is open',
  { timeout: 15 * 60_000 },
  async (t) => {
    const now = new Date();
    const { body } = await api<{ resorts: ResortView[] }>('/v1/resorts');
    const resort = inSeason(body.resorts, now);
    if (!resort) return t.skip('no seeded resort is in season today');
    const season = seasonId(resort, now);

    const init = await api<{ jobId: string }>(
      `/v1/resorts/${resort.id}/seasons/${season}/initialize`,
      { method: 'POST', body: { idempotencyKey: `it-${RUN_NONCE}-cur-init` } },
    );
    assert.equal(init.status, 202, JSON.stringify(init.body));
    await expectComplete(init.body.jobId);

    const refresh = await api<{ jobId: string }>(
      `/v1/resorts/${resort.id}/refresh`,
      {
        method: 'POST',
        body: {
          idempotencyKey: `it-${RUN_NONCE}-cur-refresh`,
          // The longest window: today's UTC day plus 14 days of forecast.
          horizonHours: 336,
          scenario: 'natural',
        },
      },
    );
    assert.equal(refresh.status, 202);
    const job = await expectComplete(refresh.body.jobId);

    const { body: doc } = await api<{
      season: string;
      provenance: { weatherKind: string };
      points: Array<{
        id: string;
        forcing: Array<{ airTempC: number | null }>;
        met: Array<{ snowDepthCm: number | null }>;
        profiles: unknown[];
      }>;
    }>(`/v1/results/${job.resultId}`);
    assert.equal(doc.season, season.replace('-', '/'));
    assert.notEqual(doc.provenance.weatherKind, 'archived');
    // Every model point the resort has (a small hill has no mid point).
    assert.deepEqual(
      doc.points.map((p) => p.id),
      resort.points.map((p) => p.id),
    );
    for (const p of doc.points) {
      assert.equal(p.met.length, 337);
      assert.ok(p.forcing.every((h) => h.airTempC !== null));
      assert.ok(p.met.every((h) => h.snowDepthCm !== null));
      assert.ok(p.profiles.length > 0);
    }
  },
);
