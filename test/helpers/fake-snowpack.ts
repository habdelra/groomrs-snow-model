#!/usr/bin/env node
// A stand-in for the SNOWPACK CLI (`snowpack -c io.ini -e <end>`), for tests
// of how failed computations are handled. Run from a run directory. Output
// uses the header of a real failed run (test/fixtures/diverged), so the
// service parses it like real SNOWPACK output.
//
// Replay mode (no FAKE_SNOWPACK_PLAN):
// - With snow in the input .sno, it replays a real failure: the partial
//   output of Blue Mountain summit (a ~1 cm snowpack failing at
//   2025-12-01T21:15), its log, exit 1. FAKE_SNOWPACK_DEPTH_FACTOR scales the
//   depth to make it a deep column.
// - A run with ATMOSPHERIC_STABILITY = NEUTRAL succeeds unless
//   FAKE_SNOWPACK_NEUTRAL_FAILS is set, with FAKE_SNOWPACK_SUCCESS_CM of snow.
//   So does one with a shorter calculation step when
//   FAKE_SNOWPACK_SHORT_STEP_WORKS is set.
// - From bare ground it succeeds with zero depth.
//
// Failure-list mode (FAKE_SNOWPACK_FAILURES = JSON of Failure[], in time
// order), for several failures in one run: a run stops at the first failure
// more than two hours after its start, with `cm` of snow, unless it has the
// setting that failure `passesWith`. Past them all it succeeds with
// FAKE_SNOWPACK_SUCCESS_CM of snow.
//
// Plan mode (FAKE_SNOWPACK_PLAN = JSON of { STATION: Plan }), for whole jobs:
// a run succeeds with `cm` of snow throughout (`melt`: falling from `cm` to
// 2 cm while losing most of its water). With `fail` it fails six hours in
// when the input .sno has snow: on forecast runs (profiles on) for
// 'forecast', on every run for 'always'; NEUTRAL stability succeeds unless
// `neutralFails`, and a shorter calculation step only with `shortStepWorks`.
// `cmPerTechHour` adds that much depth for every hour the
// forcing's PSUM_TECH is on in the run's window (machine snow, as a seed
// makes it). `onSno` starts that from the input .sno's HS_Last instead of
// `cm` when the .sno holds snow (a seed on natural snow).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Plan {
  cm: number;
  cmPerTechHour?: number;
  onSno?: boolean;
  melt?: boolean;
  fail?: 'forecast' | 'always';
  neutralFails?: boolean;
  shortStepWorks?: boolean;
}

interface Failure {
  // When the computation fails, UTC, as 2025-12-01T21:15:00.
  at: string;
  cm: number;
  passesWith?: 'shorter step' | 'NEUTRAL';
}

const FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'diverged',
);
const args = process.argv.slice(2);
const end = args[args.indexOf('-e') + 1]!;
const ini = readFileSync(args[args.indexOf('-c') + 1]!, 'utf8');
const station = /^STATION1 = (\S+)/m.exec(ini)![1]!;
const neutral = /^ATMOSPHERIC_STABILITY = NEUTRAL$/m.test(ini);
const shortStep = !/^CALCULATION_STEP_LENGTH = 15\.0$/m.test(ini);
const forecast = /^PROF_WRITE = true$/m.test(ini);
const snoPath = join('input', `${station}.sno`);
const sno = readFileSync(snoPath, 'utf8');
const profileDate = /^ProfileDate\s*=\s*(\S+)/m.exec(sno)![1]!;
const layers = Number(/^nSnowLayerData\s*=\s*(\d+)/m.exec(sno)![1]);

const partial = readFileSync(join(FIXTURES, 'bm-summit-partial.smet'), 'utf8');
const [head, data] = partial.split('[DATA]\n') as [string, string];
const fields = /^fields\s*=\s*(.+)$/m.exec(head)![1]!.trim().split(/\s+/);
const multipliers = /^units_multiplier\s*=\s*(.+)$/m
  .exec(head)![1]!
  .trim()
  .split(/\s+/)
  .map(Number);
const HS = fields.indexOf('HS_mod');
const SWE = fields.indexOf('SWE');
const rows = data.trim().split('\n');
const template = rows[0]!.trim().split(/\s+/);
const out = join('output', `${station}_run.smet`);
const HOUR = 3_600_000;
// A SMET time, with or without seconds (real .sno files carry them).
const at = (s: string) =>
  new Date(`${s.length === 16 ? `${s}:00` : s}Z`).getTime();

// One output row: depth in cm and SWE in mm, written in the header's units.
function row(t: number, cm: number, sweMm: number): string {
  const cols = [...template];
  cols[0] = new Date(t).toISOString().slice(0, 19);
  cols[HS] = String(cm / 100 / multipliers[HS]!);
  cols[SWE] = String(sweMm / multipliers[SWE]!);
  return cols.join(' ');
}

function succeed(series: (t: number, f: number) => [number, number]) {
  const lines: string[] = [];
  const t0 = at(profileDate);
  const t1 = at(end);
  for (let t = t0; t <= t1; t += HOUR)
    lines.push(row(t, ...series(t, t1 > t0 ? (t - t0) / (t1 - t0) : 1)));
  writeFileSync(out, `${head}[DATA]\n${lines.join('\n')}\n`);
  const [lastCm] = series(t1, 1);
  writeFileSync(
    join('output', `${station}_run.sno`),
    sno
      .replace(/^ProfileDate\s*=.*$/m, `ProfileDate      = ${end}`)
      .replace(/^HS_Last\s*=.*$/m, `HS_Last          = ${lastCm / 100}`)
      .replace(
        /^nSnowLayerData\s*=.*$/m,
        `nSnowLayerData   = ${lastCm > 0 ? 1 : 0}`,
      ),
  );
}

// Hours in the run's window where the forcing's PSUM_TECH column is positive.
function techHoursOn(): number {
  const smet = readFileSync(join('input', `${station}.smet`), 'utf8');
  const [h, d] = smet.split('[DATA]\n') as [string, string];
  const cols = /^fields\s*=\s*(.+)$/m.exec(h)![1]!.trim().split(/\s+/);
  const tech = cols.indexOf('PSUM_TECH');
  if (tech < 0) return 0;
  const from = at(profileDate);
  const to = at(end);
  return d
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((c) => {
      const t = new Date(`${c[0]}Z`).getTime();
      return t >= from && t < to && Number(c[tech]) > 0;
    }).length;
}

function fail(line: string) {
  process.stdout.write(`[E] [${line}`);
  process.exit(1);
}

// The output up to `ts`, `cm` deep, and SNOWPACK's log of a failure there.
function failAt(ts: string, cm: number) {
  const lines: string[] = [];
  for (let t = at(profileDate); t <= at(ts); t += HOUR)
    lines.push(row(t, cm, cm * 3));
  writeFileSync(out, `${head}[DATA]\n${lines.join('\n')}\n`);
  fail(
    `${ts}] [Snowpack.cc:998] Temperature out of bound at beginning of iteration!\n[E] [${ts}] [Snowpack.cc:2170] Snowpack computation not completed\n`,
  );
}

const failuresText = process.env.FAKE_SNOWPACK_FAILURES;
if (failuresText) {
  const next = (JSON.parse(failuresText) as Failure[]).find(
    (f) =>
      at(f.at) > at(profileDate) + 2 * HOUR &&
      !(f.passesWith === 'shorter step' && shortStep) &&
      !(f.passesWith === 'NEUTRAL' && neutral),
  );
  if (next) failAt(next.at, next.cm);
  const cm = Number(process.env.FAKE_SNOWPACK_SUCCESS_CM ?? '0');
  succeed(() => [cm, cm * 3]);
  process.exit(0);
}

const planText = process.env.FAKE_SNOWPACK_PLAN;
if (planText) {
  const plan = (JSON.parse(planText) as Record<string, Plan>)[station] ?? {
    cm: 0,
  };
  const failing =
    layers > 0 &&
    (plan.fail === 'always' || (plan.fail === 'forecast' && forecast)) &&
    (!neutral || plan.neutralFails) &&
    !(shortStep && plan.shortStepWorks);
  if (failing) {
    const t = at(profileDate) + 6 * HOUR + 15 * 60_000;
    failAt(new Date(t).toISOString().slice(0, 19), plan.cm);
  }
  if (plan.cmPerTechHour) {
    const start =
      plan.onSno && layers > 0
        ? Number(/^HS_Last\s*=\s*(\S+)/m.exec(sno)![1]) * 100
        : plan.cm;
    const cm = start + plan.cmPerTechHour * techHoursOn();
    succeed(() => [cm, cm * 3]);
    process.exit(0);
  }
  succeed((_t, f) =>
    plan.melt
      ? [plan.cm + (2 - plan.cm) * f, plan.cm * 3 + (1 - plan.cm * 3) * f]
      : [plan.cm, plan.cm * 3],
  );
  process.exit(0);
}

if (
  layers > 0 &&
  !(neutral && !process.env.FAKE_SNOWPACK_NEUTRAL_FAILS) &&
  !(shortStep && process.env.FAKE_SNOWPACK_SHORT_STEP_WORKS)
) {
  const factor = Number(process.env.FAKE_SNOWPACK_DEPTH_FACTOR ?? '1');
  const scaled = rows.map((r) => {
    const cols = r.trim().split(/\s+/);
    cols[HS] = String(Number(cols[HS]) * factor);
    return cols.join(' ');
  });
  writeFileSync(out, `${head}[DATA]\n${scaled.join('\n')}\n`);
  process.stdout.write(
    readFileSync(join(FIXTURES, 'bm-summit.stdout.log'), 'utf8'),
  );
  process.exit(1);
}
const cm = layers > 0 ? Number(process.env.FAKE_SNOWPACK_SUCCESS_CM ?? '0') : 0;
succeed(() => [cm, cm * 3]);
