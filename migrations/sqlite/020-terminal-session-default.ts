import type { Migration } from '../../packages/infrastructure/persistence/src/shared.js';

// Data-only, local upgrade. Edited/ambiguous preferences must keep their value.
// Keep these literals immutable: applied migrations are checked by checksum.
export const sqliteTerminalSessionDefaultMigration:Migration={version:20,steps:[{
  table:'terminal_settings',columns:['store_id','device_id','version','automatic_printing','session_hours'],
  sql:`UPDATE terminal_settings SET session_hours=24,version=version+1
    WHERE session_hours=1 AND version=1
    AND NOT EXISTS (
      SELECT 1 FROM operation_outbox o
      WHERE o.store_id=terminal_settings.store_id AND o.device_id=terminal_settings.device_id
      AND o.event_type='terminal.settings.updated.v1'
    )`,
}]};
