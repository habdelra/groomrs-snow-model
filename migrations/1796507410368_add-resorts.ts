import type { ColumnDefinitions, MigrationBuilder } from 'node-pg-migrate';

export const shorthands: ColumnDefinitions | undefined = undefined;

// Resorts added through POST /v1/resorts (src/resorts/store.ts). The YAML
// files in config/resorts stay the built-in seeds; the service loads both at
// startup, and an id in both is a startup error. A row is never updated or
// replaced: a changed config would orphan the resort's saved state, which is
// keyed by configVersion.
//
// api_keys.can_add_resorts is the permission POST /v1/resorts checks. Off for
// every existing and new key unless issued with `key:create --can-add-resorts`.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn('api_keys', {
    can_add_resorts: { type: 'boolean', notNull: true, default: false },
  });
  pgm.createTable('resorts', {
    // Equals config.id.
    id: { type: 'text', primaryKey: true },
    // The validated resort config, exactly the YAML schema
    // (ResortConfigSchema in src/resorts/registry.ts), metric. jsonb reorders
    // keys, so configVersion is computed from the re-validated config, never
    // from this column's text.
    config: { type: 'jsonb', notNull: true },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('now()'),
    },
    // The key that added it, so an addition stays attributable.
    created_by: { type: 'uuid', references: 'api_keys' },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable('resorts');
  pgm.dropColumn('api_keys', 'can_add_resorts');
}
