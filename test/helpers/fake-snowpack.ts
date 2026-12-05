#!/usr/bin/env node
// A stand-in for the SNOWPACK CLI (`snowpack -c io.ini -e <end>`), for unit
// tests of how a failed computation is handled. Run from a run directory:
//
// - With snow in the input .sno, it replays a real failure: it writes the
//   partial output of test/fixtures/diverged (Blue Mountain summit, a ~1 cm
//   snowpack, failing at 2025-12-01T21:15), prints its log and exits 1.
//   FAKE_SNOWPACK_DEPTH_FACTOR scales the snow depth it writes, to make the
//   same failure happen on a deep column.
// - From bare ground, it "succeeds": an hourly series of zero depth from the
//   .sno's ProfileDate to the end, and a final .sno.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const sno = readFileSync(join('input', `${station}.sno`), 'utf8');
const profileDate = /^ProfileDate\s*=\s*(\S+)/m.exec(sno)![1]!;
const layers = Number(/^nSnowLayerData\s*=\s*(\d+)/m.exec(sno)![1]);

const partial = readFileSync(join(FIXTURES, 'bm-summit-partial.smet'), 'utf8');
const [head, data] = partial.split('[DATA]\n') as [string, string];
const fields = /^fields\s*=\s*(.+)$/m.exec(head)![1]!.trim().split(/\s+/);
const hs = fields.indexOf('HS_mod');
const rows = data.trim().split('\n');
const out = join('output', `${station}_run.smet`);

if (layers > 0) {
  const factor = Number(process.env.FAKE_SNOWPACK_DEPTH_FACTOR ?? '1');
  const scaled = rows.map((r) => {
    const cols = r.trim().split(/\s+/);
    cols[hs] = String(Number(cols[hs]) * factor);
    return cols.join(' ');
  });
  writeFileSync(out, `${head}[DATA]\n${scaled.join('\n')}\n`);
  process.stdout.write(
    readFileSync(join(FIXTURES, 'bm-summit.stdout.log'), 'utf8'),
  );
  process.exit(1);
}

const template = rows[0]!.trim().split(/\s+/);
const lines: string[] = [];
for (
  let t = new Date(`${profileDate}:00Z`).getTime();
  t <= new Date(`${end}:00Z`).getTime();
  t += 3_600_000
) {
  const cols = [...template];
  cols[0] = new Date(t).toISOString().slice(0, 19);
  cols[hs] = '0';
  lines.push(cols.join(' '));
}
writeFileSync(out, `${head}[DATA]\n${lines.join('\n')}\n`);
writeFileSync(
  join('output', `${station}_run.sno`),
  sno.replace(/^ProfileDate\s*=.*$/m, `ProfileDate      = ${end}`),
);
