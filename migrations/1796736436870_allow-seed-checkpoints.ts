import type { ColumnDefinitions, MigrationBuilder } from 'node-pg-migrate';

export const shorthands: ColumnDefinitions | undefined = undefined;

// A 'seed' checkpoint is the managed chain's starting state when a season is
// initialized with the resort's reported base depth (InitializeRequest
// baseDepthCm): machine snow of that depth at the spin-up's end, built apart
// from the weather. The managed chain starts from it instead of the natural
// spin-up state. Widening the allowed values is backward compatible: running
// code never writes 'seed' and filters by scenario on every read.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.dropConstraint('state_checkpoints', 'state_checkpoints_scenario_check');
  pgm.addConstraint('state_checkpoints', 'state_checkpoints_scenario_check', {
    check: "scenario IN ('natural', 'managed', 'seed')",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql("DELETE FROM state_checkpoints WHERE scenario = 'seed'");
  pgm.dropConstraint('state_checkpoints', 'state_checkpoints_scenario_check');
  pgm.addConstraint('state_checkpoints', 'state_checkpoints_scenario_check', {
    check: "scenario IN ('natural', 'managed')",
  });
}
