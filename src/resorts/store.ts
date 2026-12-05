import { getPool } from '../db.ts';
import type { ResortConfig, StoredResort } from './registry.ts';

// Resorts added through POST /v1/resorts, in the `resorts` table. The YAML
// seeds in config/resorts are not stored here. Rows are only ever inserted:
// replacing a config would orphan the saved state built under the old one.

export interface ResortStore {
  // Inserts `config` unless a row with its id exists. Returns null when it
  // inserted, or the config already stored under that id.
  insert(config: ResortConfig, createdBy: string | null): Promise<unknown>;
}

export async function listStoredResorts(): Promise<StoredResort[]> {
  const { rows } = await getPool().query<StoredResort>(
    'SELECT id, config FROM resorts ORDER BY id',
  );
  return rows;
}

export const dbResortStore: ResortStore = {
  async insert(config, createdBy) {
    const { rowCount } = await getPool().query(
      `INSERT INTO resorts (id, config, created_by) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [config.id, JSON.stringify(config), createdBy],
    );
    if (rowCount) return null;
    const { rows } = await getPool().query<{ config: unknown }>(
      'SELECT config FROM resorts WHERE id = $1',
      [config.id],
    );
    return rows[0]?.config ?? null;
  },
};
