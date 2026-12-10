import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  establishedDepthCm,
  type ManagedOutcome,
  unappliedReason,
} from '../../src/jobs/managed.ts';

const at = (iso: string) => new Date(iso);

test('a base-depth reading on the day a season was initialized has no day before it to take machine snow', () => {
  // Phoenix Park, Dec 2026: initialized and refreshed the same UTC day, so the
  // chain starts at the target and a reading that day compares against the
  // start itself.
  const t0 = at('2026-12-05T00:00:00Z');
  assert.equal(
    unappliedReason(at('2026-12-05T12:00:00Z'), t0, t0),
    'no_days_before',
  );
  // A day later the same reading is compared at the end of its day.
  assert.equal(
    unappliedReason(at('2026-12-05T12:00:00Z'), t0, at('2026-12-06T00:00:00Z')),
    null,
  );
});

test("a reading after the chain's first day is answered", () => {
  const t0 = at('2026-12-01T00:00:00Z');
  const target = at('2026-12-05T00:00:00Z');
  // Inside the target's own day it is compared at the target.
  assert.equal(unappliedReason(at('2026-12-05T23:59:00Z'), t0, target), null);
  // Before it, at the end of its own day.
  assert.equal(unappliedReason(at('2026-12-02T08:00:00Z'), t0, target), null);
  // On the chain's first day, at the end of that day, which is after t0.
  assert.equal(unappliedReason(at('2026-12-01T08:00:00Z'), t0, target), null);
});

test('a reading at the chain start itself is never answered', () => {
  // A date-level report sent as midnight UTC on the day the season was
  // initialized: it is the spin-up state's own time, so no refresh, however
  // late, has a day before it.
  const t0 = at('2026-12-05T00:00:00Z');
  for (const target of [
    t0,
    at('2026-12-06T00:00:00Z'),
    at('2027-01-05T00:00:00Z'),
  ])
    assert.equal(unappliedReason(t0, t0, target), 'at_chain_start');
});

test('an established base counts the deeper of the managed depth and the latest report in the lookback', () => {
  const target = at('2026-12-10T00:00:00Z');
  const outcome = (depthCm: number, readings: Array<[string, number]>) =>
    ({
      checkpoint: { snowDepthCm: depthCm },
      applied: {
        baseDepth: readings.map(([comparedAt, reportedCm]) => ({
          comparedAt,
          reportedCm,
        })),
      },
    }) as unknown as ManagedOutcome;
  // An unseeded chain far below the resort's figure: the report counts.
  assert.equal(
    establishedDepthCm(outcome(28, [['2026-12-09T00:00:00.000Z', 91]]), target),
    91,
  );
  // The model deeper than the report: the model counts.
  assert.equal(
    establishedDepthCm(outcome(95, [['2026-12-09T00:00:00.000Z', 80]]), target),
    95,
  );
  // A report older than the snowmaking lookback doesn't count.
  assert.equal(
    establishedDepthCm(
      outcome(40, [['2026-11-20T00:00:00.000Z', 120]]),
      target,
    ),
    40,
  );
  // The latest reading in the lookback is the one that counts.
  assert.equal(
    establishedDepthCm(
      outcome(30, [
        ['2026-12-05T00:00:00.000Z', 100],
        ['2026-12-09T00:00:00.000Z', 60],
      ]),
      target,
    ),
    60,
  );
});
