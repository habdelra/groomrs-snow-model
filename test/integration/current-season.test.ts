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

// The resort whose typical season contains today (MM-DD), so the first test
// models a season in progress on purpose. Outside every season (northern
// autumn, say) there is none. A closed season's melting snowpack is covered by
// the second test, which picks a resort out of season.
function isInSeason(r: ResortView, now: Date): boolean {
  const md = now.toISOString().slice(5, 10);
  const { typicalOpening: o, typicalClosing: c } = r.season;
  return o <= c ? md >= o && md <= c : md >= o || md <= c;
}

function inSeason(resorts: ResortView[], now: Date): ResortView | undefined {
  return resorts.find((r) => isInSeason(r, now));
}

interface Column {
  state: 'present' | 'melted_out' | 'not_modelled';
  thresholdCm: number;
  snowDepthCm: number | null;
  maxSnowDepthCm: number | null;
  meltedOutAt: string | null;
  reason: 'below_threshold' | 'model_diverged' | null;
  message: string | null;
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
    // Whichever resort is open: Blue Mountain has two points, Vail three.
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

test(
  "a resort out of season completes, reporting each point's snow column",
  { timeout: 15 * 60_000 },
  async (t) => {
    const now = new Date();
    const { body } = await api<{ resorts: ResortView[] }>('/v1/resorts');
    const resort = body.resorts.find((r) => !isInSeason(r, now));
    if (!resort) return t.skip('every seeded resort is in season today');
    const season = seasonId(resort, now);

    const init = await api<{ jobId: string }>(
      `/v1/resorts/${resort.id}/seasons/${season}/initialize`,
      { method: 'POST', body: { idempotencyKey: `it-${RUN_NONCE}-off-init` } },
    );
    assert.equal(init.status, 202, JSON.stringify(init.body));
    await expectComplete(init.body.jobId);

    // Never failed because a column has gone: the job completes.
    const refresh = await api<{ jobId: string }>(
      `/v1/resorts/${resort.id}/refresh`,
      {
        method: 'POST',
        body: {
          idempotencyKey: `it-${RUN_NONCE}-off-refresh`,
          horizonHours: 336,
          scenario: 'natural',
        },
      },
    );
    assert.equal(refresh.status, 202);
    const job = await expectComplete(refresh.body.jobId);

    const { body: doc } = await api<{
      window: { from: string };
      provenance: { bareGroundRestarts: Array<{ pointId: string }> };
      points: Array<{
        id: string;
        column: Column;
        forcing: Array<{ airTempC: number | null }>;
        met: Array<{ time: string; snowDepthCm: number | null }>;
      }>;
    }>(`/v1/results/${job.resultId}`);
    assert.ok(Array.isArray(doc.provenance.bareGroundRestarts));
    for (const p of doc.points) {
      const c = p.column;
      // The weather is there whatever the snow did.
      assert.equal(p.forcing.length, 337, p.id);
      assert.ok(
        p.forcing.every((h) => h.airTempC !== null),
        p.id,
      );
      assert.equal(c.thresholdCm, 5);
      if (c.state === 'not_modelled') {
        assert.equal(c.reason, 'model_diverged');
        assert.ok(c.message);
        assert.deepEqual(p.met, []);
        continue;
      }
      assert.equal(p.met.length, 337, p.id);
      assert.equal(c.snowDepthCm, p.met[0]!.snowDepthCm, p.id);
      const max = Math.max(...p.met.map((h) => h.snowDepthCm!));
      assert.equal(c.maxSnowDepthCm, max, p.id);
      if (max >= 5) {
        assert.equal(c.state, 'present', p.id);
        assert.equal(c.reason, null, p.id);
      } else {
        assert.equal(c.state, 'melted_out', p.id);
        assert.equal(c.reason, 'below_threshold', p.id);
        assert.ok(c.message, p.id);
      }
    }
  },
);
