import type { MetHour } from './parse.ts';

// A point has a usable snow column when the modelled depth reaches this. Below
// it the ground is bare or close to it: a few centimetres sit on unfrozen
// ground (TSG = 0 °C) and melt within days, and this is the regime where
// SNOWPACK's surface energy balance can diverge (snowpack-runtime skill). The
// reasoning is in docs/api/result-document.md#column.
export const COLUMN_THRESHOLD_CM = 5;

export type ColumnState = 'present' | 'melted_out' | 'not_modelled';
export type ColumnReason = 'below_threshold' | 'model_diverged';

export interface Column {
  state: ColumnState;
  thresholdCm: number;
  snowDepthCm: number | null;
  maxSnowDepthCm: number | null;
  meltedOutAt: string | null;
  reason: ColumnReason | null;
  message: string | null;
}

type DepthHour = Pick<MetHour, 'time' | 'snowDepthCm'>;

function depths(met: DepthHour[]): Array<{ time: string; cm: number }> {
  return met.flatMap((h) =>
    h.snowDepthCm === null ? [] : [{ time: h.time, cm: h.snowDepthCm }],
  );
}

// When the depth last fell below the threshold, provided it is still below at
// the end of `met`. When it never reached the threshold within `met`, the
// answer is what was known before the series started (`before`).
export function meltedOutAt(
  met: DepthHour[],
  before: string | null,
  thresholdCm = COLUMN_THRESHOLD_CM,
): string | null {
  const rows = depths(met);
  let lastAbove = -1;
  for (let i = 0; i < rows.length; i++)
    if (rows[i]!.cm >= thresholdCm) lastAbove = i;
  if (lastAbove === -1) return before;
  if (lastAbove === rows.length - 1) return null;
  return rows[lastAbove + 1]!.time;
}

// The column over a result window, from the modelled hourly depth.
export function columnFromMet(
  met: DepthHour[],
  opts: {
    from: string;
    // Depth of the state the run started from, used when the window has no
    // modelled hour at `from`.
    startDepthCm: number;
    // The melt-out the saved state already knew of (null when none).
    meltedOutBefore: string | null;
    thresholdCm?: number;
  },
): Column {
  const thresholdCm = opts.thresholdCm ?? COLUMN_THRESHOLD_CM;
  const rows = depths(met);
  const atStart =
    rows.find((r) => r.time === opts.from)?.cm ?? opts.startDepthCm;
  const max = rows.length ? Math.max(...rows.map((r) => r.cm)) : atStart;
  const present = max >= thresholdCm;
  return {
    state: present ? 'present' : 'melted_out',
    thresholdCm,
    snowDepthCm: atStart,
    maxSnowDepthCm: max,
    meltedOutAt: meltedOutAt(met, opts.meltedOutBefore, thresholdCm),
    reason: present ? null : 'below_threshold',
    message: present
      ? null
      : `modelled snow depth stayed below ${thresholdCm} cm in all ${rows.length} hours of the window (max ${max} cm)`,
  };
}

// A point SNOWPACK could not model: no depths, the error line as the message.
export function notModelledColumn(
  line: string,
  meltedOutBefore: string | null,
  thresholdCm = COLUMN_THRESHOLD_CM,
): Column {
  return {
    state: 'not_modelled',
    thresholdCm,
    snowDepthCm: null,
    maxSnowDepthCm: null,
    meltedOutAt: meltedOutBefore,
    reason: 'model_diverged',
    message: line || 'SNOWPACK stopped before the end of the window',
  };
}

// True when a run's column melted through the threshold and some snow is
// left: it reached the threshold at some hour and ends below it, above zero.
// Such a state is saved as bare ground, so the next run starts clean instead
// of carrying a degenerate few-centimetre column forward.
export function meltedThrough(
  met: DepthHour[],
  thresholdCm = COLUMN_THRESHOLD_CM,
): boolean {
  const rows = depths(met);
  const last = rows.at(-1);
  if (!last || last.cm >= thresholdCm || last.cm <= 0) return false;
  return rows.some((r) => r.cm >= thresholdCm);
}

// Where to restart a run whose computation failed, and the depth there: the
// last modelled hour before the failing step's hour (that hour's own output
// row may already be corrupt), or the run's start when there is none.
export function divergenceRestart(
  failedAt: Date | null,
  partialMet: DepthHour[],
  from: Date,
  startDepthCm: number,
): { at: Date; snowDepthCm: number } {
  const rows = depths(partialMet).filter((r) => r.time >= from.toISOString());
  const failHour = failedAt
    ? Math.floor(failedAt.getTime() / 3_600_000) * 3_600_000
    : rows.length
      ? new Date(rows.at(-1)!.time).getTime()
      : from.getTime();
  const limit = new Date(failHour - 3_600_000).toISOString();
  const before = rows.filter((r) => r.time <= limit).at(-1);
  if (!before || before.time <= from.toISOString())
    return { at: from, snowDepthCm: before?.cm ?? startDepthCm };
  return { at: new Date(before.time), snowDepthCm: before.cm };
}
