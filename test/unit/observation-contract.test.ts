import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Observation } from '../../src/contract/v1.ts';

const reading = {
  kind: 'base_depth',
  key: 'unit/reset',
  skiDay: '2026-01-12',
  status: 'reported',
  depthCm: 25,
  location: 'resort',
  validFrom: '2026-01-12T12:00:00Z',
  observedAt: '2026-01-12T12:00:00Z',
  source: 'human',
};

test('a reported base depth may reset the model', () => {
  const parsed = Observation.safeParse({ ...reading, reset: true });
  assert.ok(parsed.success, parsed.error?.message);
  assert.equal(parsed.data.kind === 'base_depth' && parsed.data.reset, true);
});

test('only a reported base depth can reset the model', () => {
  const parsed = Observation.safeParse({
    ...reading,
    status: 'not_reported',
    depthCm: undefined,
    reset: true,
  });
  assert.equal(parsed.success, false);
  assert.match(
    parsed.error!.message,
    /only a reported base depth can reset the model/,
  );
});

test('a reset needs a depth above 0 and at most 1000 cm', () => {
  for (const depthCm of [0, 1001]) {
    const parsed = Observation.safeParse({ ...reading, depthCm, reset: true });
    assert.equal(parsed.success, false, String(depthCm));
    assert.match(parsed.error!.message, /a reset needs 0 < depthCm <= 1000/);
  }
  assert.ok(Observation.safeParse({ ...reading, depthCm: 0 }).success);
});
