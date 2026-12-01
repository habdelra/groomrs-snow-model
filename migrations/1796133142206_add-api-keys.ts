import type { ColumnDefinitions, MigrationBuilder } from 'node-pg-migrate';

export const shorthands: ColumnDefinitions | undefined = undefined;

// API keys callers authenticate with (src/api/keys.ts). Only a SHA-256 hash of
// each key is stored, never the key itself; keys are 32 random bytes, so an
// unsalted hash can't be reversed by guessing. Each key is attributed to a
// person, so a caller can be followed up.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable('api_keys', {
    id: { type: 'uuid', primaryKey: true },
    // Who the key was issued to, e.g. "Boxel groomrs-beta automations".
    name: { type: 'text', notNull: true },
    email: { type: 'text', notNull: true },
    key_hash: { type: 'bytea', notNull: true, unique: true },
    // The first characters of the key, to recognize it in listings and logs.
    key_prefix: { type: 'text', notNull: true },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('now()'),
    },
    // Refreshed at most once a minute per key.
    last_used_at: { type: 'timestamptz' },
    // A revoked key is kept so past use stays attributable.
    revoked_at: { type: 'timestamptz' },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable('api_keys');
}
