import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getPool } from '../db.ts';

// API keys, stored as SHA-256 hashes in `api_keys` and attributed to a name
// and email. The key itself is shown once, when it is created.

export const KEY_PREFIX = 'gsm_';
// How much of a key is kept in the clear to recognize it: "gsm_" + 6 chars.
const SHOWN_CHARS = KEY_PREFIX.length + 6;

export interface ApiKeyRow {
  id: string;
  name: string;
  email: string;
  keyPrefix: string;
  // May add resorts through POST /v1/resorts.
  canAddResorts: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

export function hashKey(key: string): Buffer {
  return createHash('sha256').update(key, 'utf8').digest();
}

export function generateKey(): string {
  return KEY_PREFIX + randomBytes(32).toString('base64url');
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

// Stores a key for `name`/`email`. `key` imports an existing secret (at least
// 32 characters); otherwise a new one is generated. Returns the key in the
// clear: the only time it is available. `canAddResorts` grants POST
// /v1/resorts; off by default.
export async function createApiKey(opts: {
  name: string;
  email: string;
  key?: string;
  canAddResorts?: boolean;
}): Promise<{ id: string; key: string; keyPrefix: string }> {
  const name = opts.name.trim();
  const email = opts.email.trim();
  if (!name) throw new Error('a key needs a name');
  if (!EMAIL.test(email)) throw new Error(`not an email address: ${email}`);
  const key = opts.key?.trim() || generateKey();
  if (key.length < 32 || /\s/.test(key))
    throw new Error('an imported key needs at least 32 characters, no spaces');
  const id = randomUUID();
  const keyPrefix = key.slice(0, SHOWN_CHARS);
  await getPool().query(
    `INSERT INTO api_keys (id, name, email, key_hash, key_prefix, can_add_resorts)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, name, email, hashKey(key), keyPrefix, opts.canAddResorts ?? false],
  );
  return { id, key, keyPrefix };
}

export async function listApiKeys(): Promise<ApiKeyRow[]> {
  const { rows } = await getPool().query(
    `SELECT id, name, email, key_prefix, can_add_resorts, created_at,
            last_used_at, revoked_at
       FROM api_keys ORDER BY created_at`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    keyPrefix: r.key_prefix,
    canAddResorts: r.can_add_resorts,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
  }));
}

// Revokes by id or by the shown prefix; refuses a prefix that matches more
// than one live key. Returns the revoked row, or null when nothing matched.
export async function revokeApiKey(
  idOrPrefix: string,
): Promise<ApiKeyRow | null> {
  const live = (await listApiKeys()).filter((k) => !k.revokedAt);
  const matches = live.filter(
    (k) => k.id === idOrPrefix || k.keyPrefix === idOrPrefix,
  );
  if (matches.length > 1)
    throw new Error(`${idOrPrefix} matches ${matches.length} keys; use the id`);
  const match = matches[0];
  if (!match) return null;
  await getPool().query(
    'UPDATE api_keys SET revoked_at = now() WHERE id = $1',
    [match.id],
  );
  return { ...match, revokedAt: new Date() };
}

export interface Caller {
  id: string;
  name: string;
  email: string;
  canAddResorts: boolean;
}

// The live key matching `key`, or null. Lookup is by hash, so the comparison
// never touches the key's characters.
export async function findCaller(key: string): Promise<Caller | null> {
  const { rows } = await getPool().query(
    `SELECT id, name, email, can_add_resorts AS "canAddResorts"
       FROM api_keys
      WHERE key_hash = $1 AND revoked_at IS NULL`,
    [hashKey(key)],
  );
  return rows[0] ?? null;
}

export async function touchApiKey(id: string): Promise<void> {
  await getPool().query(
    `UPDATE api_keys SET last_used_at = now()
      WHERE id = $1
        AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [id],
  );
}
