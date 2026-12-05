import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { Hemisphere, SeasonPolicy } from '../season.ts';

// Free text that is written into SMET headers (station_name), so a newline
// or other control character would inject header lines.
const hasControlChar = (s: string) =>
  [...s].some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
const text = z
  .string()
  .min(1)
  .refine((s) => !hasControlChar(s), 'no control characters or newlines');

function isIanaTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// The resort config: a YAML seed in config/resorts, or the body of
// POST /v1/resorts (stored in the `resorts` table). Both go through this one
// schema, which also fixes key order, so configVersion doesn't depend on how
// the config was written or on jsonb's key order. It is an HTTP boundary:
// `weather.model` becomes a path segment of the weather cache, `name` goes
// into SMET headers and `timezone` into Intl, so each is checked here.
// Refinements don't change the parsed output, so configVersions don't move.
// Tightening this later fails any stored row that no longer passes, and that
// stops the service at startup (ResortRegistry.load).
export const ResortConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: text,
  location: z.object({
    country: z.string().length(2),
    region: text,
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    timezone: z.string().refine(isIanaTimeZone, 'unknown IANA time zone'),
  }),
  hemisphere: z.enum(['north', 'south']),
  elevationsM: z
    .object({ base: z.number(), summit: z.number() })
    .refine((e) => e.summit > e.base, 'summit must be above base'),
  season: z.object({
    typicalOpening: z.string().regex(/^\d{2}-\d{2}$/),
    typicalClosing: z.string().regex(/^\d{2}-\d{2}$/),
    spinupDays: z.number().int().min(1).max(365),
  }),
  weather: z.object({
    provider: z.literal('open-meteo'),
    // A path segment of the weather cache: lowercase, digits, underscores.
    model: z.string().regex(/^[a-z0-9_]+$/),
  }),
  sources: z.array(z.string().url()).default([]),
});

export type ResortConfig = z.infer<typeof ResortConfigSchema>;

export type Band = 'base' | 'mid' | 'summit';

export interface ModelPoint {
  id: Band;
  elevationM: number;
}

export interface Resort extends ResortConfig {
  hemisphere: Hemisphere;
  season: SeasonPolicy;
  points: ModelPoint[];
  // Content hash of the config; changes whenever geometry, season policy or
  // weather model change, so results record which configuration made them.
  configVersion: string;
}

// Vertical-drop thresholds for how many SNOWPACK columns a resort gets
// (snow-carving-model-v3 §28): one point under ~300 m, base + summit up to
// ~800 m, base + mid + summit above. Starting values, not calibrated.
export const ONE_POINT_MAX_DROP_M = 300;
export const TWO_POINT_MAX_DROP_M = 800;

export function modelPoints(base: number, summit: number): ModelPoint[] {
  const drop = summit - base;
  const mid = Math.round((base + summit) / 2);
  if (drop < ONE_POINT_MAX_DROP_M) return [{ id: 'mid', elevationM: mid }];
  if (drop < TWO_POINT_MAX_DROP_M) {
    return [
      { id: 'base', elevationM: base },
      { id: 'summit', elevationM: summit },
    ];
  }
  return [
    { id: 'base', elevationM: base },
    { id: 'mid', elevationM: mid },
    { id: 'summit', elevationM: summit },
  ];
}

export function parseResort(source: string, extraVersionInput = ''): Resort {
  return resortFromConfig(parseYaml(source), extraVersionInput);
}

// Validates a config (from YAML, JSON or the database) and derives its points
// and configVersion. A config gives the same configVersion whichever way it
// was loaded.
export function resortFromConfig(raw: unknown, extraVersionInput = ''): Resort {
  const config = ResortConfigSchema.parse(raw);
  const configVersion = createHash('sha256')
    .update(JSON.stringify(config))
    .update(extraVersionInput)
    .digest('hex')
    .slice(0, 12);
  return {
    ...config,
    points: modelPoints(config.elevationsM.base, config.elevationsM.summit),
    configVersion,
  };
}

// A resort row from the `resorts` table (src/resorts/store.ts).
export interface StoredResort {
  id: string;
  config: unknown;
}

// One registry per process, shared by the routes and the job worker, so a
// resort added through the API is usable by both at once.
export class ResortRegistry {
  readonly #resorts = new Map<string, Resort>();
  readonly #extraVersionInput: string;

  // `extraVersionInput` lets the caller fold the SNOWPACK ini template into
  // every resort's configVersion, since it shapes results just as much. It is
  // kept so `build()` versions an added resort the same way.
  constructor(resorts: Resort[], extraVersionInput = '') {
    this.#extraVersionInput = extraVersionInput;
    for (const r of resorts) this.add(r);
  }

  // The YAML seeds in `dir` plus the `stored` rows from the database. An id
  // in both, or twice in either, is a startup error.
  static load(
    dir: string,
    extraVersionInput = '',
    stored: StoredResort[] = [],
  ): ResortRegistry {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.yaml'))
      .sort();
    const seeds = files.map((f) => {
      const resort = parseResort(
        readFileSync(join(dir, f), 'utf8'),
        extraVersionInput,
      );
      if (`${resort.id}.yaml` !== f) {
        throw new Error(`${f}: file name must match resort id ${resort.id}`);
      }
      return resort;
    });
    const seedIds = new Set(seeds.map((r) => r.id));
    const added = stored.map((row) => {
      if (seedIds.has(row.id))
        throw new Error(
          `resort ${row.id} is both in config/resorts and in the resorts table`,
        );
      const resort = resortFromConfig(row.config, extraVersionInput);
      if (resort.id !== row.id)
        throw new Error(
          `resorts row ${row.id} holds a config for ${resort.id}`,
        );
      return resort;
    });
    return new ResortRegistry([...seeds, ...added], extraVersionInput);
  }

  // A resort from `raw` versioned like every other in this registry; throws
  // a ZodError when the config is invalid. Doesn't add it.
  build(raw: unknown): Resort {
    return resortFromConfig(raw, this.#extraVersionInput);
  }

  // Makes a resort available to every user of this registry. Never replaces
  // one: a changed config under the same id would orphan its saved state.
  add(resort: Resort): void {
    if (this.#resorts.has(resort.id))
      throw new Error(`duplicate resort id ${resort.id}`);
    this.#resorts.set(resort.id, resort);
  }

  get(id: string): Resort | undefined {
    return this.#resorts.get(id);
  }

  // Ordered by id, seeds and added resorts together.
  all(): Resort[] {
    return [...this.#resorts.values()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
  }
}
