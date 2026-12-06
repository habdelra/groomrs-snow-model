import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unappliedReason } from '../../src/jobs/managed.ts';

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
