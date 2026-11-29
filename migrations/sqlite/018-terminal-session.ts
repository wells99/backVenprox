import type { Migration } from '../../packages/infrastructure/persistence/src/shared.js';
// This preference belongs to this terminal; the remote schema remains version 17.
export const sqliteTerminalSessionMigration:Migration={version:18,steps:[{
  table:'terminal_settings',columns:['store_id','device_id','version','automatic_printing','session_hours'],checkColumn:'session_hours',
  sql:'ALTER TABLE terminal_settings ADD COLUMN session_hours INTEGER NOT NULL DEFAULT 1 CHECK(session_hours BETWEEN 1 AND 24)',
}]};
