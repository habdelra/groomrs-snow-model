import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  columnFromMet,
  COLUMN_THRESHOLD_CM,
  meltedOutAt,
  meltedThrough,
} from '../../src/snowpack/column.ts';
import { parseMet } from '../../src/snowpack/parse.ts';
import { fixture } from '../helpers/fixtures.ts';

// el-colorado-*.smet are real SNOWPACK 3.7.0 forecasts made on 2026-12-05,
// two months after El Colorado's season closed: base and mid bare for the
// first days, then a forecast storm builds 21 cm at base that melts out again.

test('the column threshold is 5 cm', () => {
  assert.equal(COLUMN_THRESHOLD_CM, 5);
});

test('a column that melts out inside the window is present, with its melt-out time', () => {
  const met = parseMet(fixture('el-colorado-base-melt-out.smet'));
  assert.equal(met[0]!.time, '2026-12-11T00:00:00.000Z');
  const column = columnFromMet(met, {
    from: met[0]!.time,
    startDepthCm: 0,
    meltedOutBefore: '2026-11-25T17:00:00.000Z',
  });
  assert.equal(column.state, 'present');
  assert.equal(column.thresholdCm, 5);
  assert.equal(column.snowDepthCm, 0);
  assert.equal(column.maxSnowDepthCm, 21.421);
  // It fell below 5 cm for good on the 15th; the earlier melt-out is stale.
  assert.equal(column.meltedOutAt, '2026-12-15T17:00:00.000Z');
  assert.equal(column.reason, null);
  assert.equal(column.message, null);
});

test('a melting-out point: after the melt the window has no column, and the melt-out carries over', () => {
  const met = parseMet(fixture('el-colorado-base-melt-out.smet'));
  const upTo = met.filter((h) => h.time <= '2026-12-16T00:00:00.000Z');
  // The state saved at 16 Dec 00:00 (4.3 cm, melted through 5 cm) is
  // dropped to bare ground, and it knows when the column went.
  assert.equal(meltedThrough(upTo), true);
  const known = meltedOutAt(upTo, null);
  assert.equal(known, '2026-12-15T17:00:00.000Z');

  const later = met.filter((h) => h.time >= '2026-12-16T00:00:00.000Z');
  const column = columnFromMet(later, {
    from: later[0]!.time,
    startDepthCm: 0,
    meltedOutBefore: known,
  });
  assert.equal(column.state, 'melted_out');
  assert.equal(column.reason, 'below_threshold');
  assert.equal(column.meltedOutAt, '2026-12-15T17:00:00.000Z');
  assert.ok(column.maxSnowDepthCm! < 5);
  assert.match(column.message!, /stayed below 5 cm in all \d+ hours/);
});

test('an all-points-bare resort: every point is melted_out', () => {
  const points = [
    // Melt-out times the 2026 spin-up found (2026-12-05).
    {
      id: 'base',
      file: 'el-colorado-base-bare.smet',
      before: '2026-11-25T17:00:00.000Z',
    },
    {
      id: 'mid',
      file: 'el-colorado-mid-bare.smet',
      before: '2026-12-03T04:00:00.000Z',
    },
  ];
  for (const p of points) {
    const met = parseMet(fixture(p.file));
    assert.equal(met[0]!.time, '2026-12-05T00:00:00.000Z');
    const column = columnFromMet(met, {
      from: '2026-12-05T00:00:00.000Z',
      startDepthCm: 0,
      meltedOutBefore: p.before,
    });
    assert.equal(column.state, 'melted_out', p.id);
    assert.equal(column.snowDepthCm, 0, p.id);
    assert.ok(column.maxSnowDepthCm! < 5, p.id);
    assert.equal(column.meltedOutAt, p.before, p.id);
    assert.equal(column.reason, 'below_threshold', p.id);
  }
});

test('a deep column is present and has no melt-out', () => {
  const met = parseMet(fixture('vail-base-run.smet'));
  const column = columnFromMet(met, {
    from: '2026-02-01T00:00:00.000Z',
    startDepthCm: 0,
    meltedOutBefore: null,
  });
  assert.equal(column.state, 'present');
  assert.equal(column.snowDepthCm, 37.313);
  assert.equal(column.meltedOutAt, null);
  assert.equal(meltedThrough(met), false);
});

test('a thin column that never reached the threshold is not dropped', () => {
  // Early-season snow, or one hour of machine snow, builds up from there.
  const met = [0, 1.5, 3.4, 3.2].map((cm, i) => ({
    time: `2026-11-20T0${i}:00:00.000Z`,
    snowDepthCm: cm,
    sweMm: cm * 3,
  }));
  assert.equal(meltedThrough(met), false);
  assert.equal(meltedOutAt(met, null), null);
  const column = columnFromMet(met, {
    from: met[0]!.time,
    startDepthCm: 0,
    meltedOutBefore: null,
  });
  assert.equal(column.state, 'melted_out');
  assert.equal(column.meltedOutAt, null);
});

test('a column that only settles below the threshold is not dropped', () => {
  // A 6 cm storm (or two hours of machine snow, groomed) settling to 4.5 cm
  // overnight keeps all its water: that is not melt.
  const met = [6, 5.6, 5.2, 4.9, 4.7, 4.5].map((cm, i) => ({
    time: `2026-11-20T0${i}:00:00.000Z`,
    snowDepthCm: cm,
    sweMm: 6.2,
  }));
  assert.equal(meltedThrough(met), false);
  // Losing a little water to sublimation doesn't make it melt either.
  met.at(-1)!.sweMm = 5.9;
  assert.equal(meltedThrough(met), false);
  // Losing a quarter of it does.
  met.at(-1)!.sweMm = 4.6;
  assert.equal(meltedThrough(met), true);
});
