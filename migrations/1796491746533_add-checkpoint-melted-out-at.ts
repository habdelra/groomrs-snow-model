import type { ColumnDefinitions, MigrationBuilder } from 'node-pg-migrate';

export const shorthands: ColumnDefinitions | undefined = undefined;

// When a saved state's snow column melted out: the hour its modelled depth
// last fell below the column threshold (COLUMN_THRESHOLD_CM in
// src/snowpack/column.ts), carried forward from state to state while the
// depth stays below it. Null while the column is present, when the point never
// had one this season, and for states saved before this column existed. A
// result reports it as column.meltedOutAt when the window has no column.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn('state_checkpoints', {
    melted_out_at: { type: 'timestamptz' },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumn('state_checkpoints', 'melted_out_at');
}
