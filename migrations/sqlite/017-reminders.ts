import type { Migration } from '../../packages/infrastructure/persistence/src/shared.js';
export const sqliteRemindersMigration: Migration = { version: 17, steps: [
  { table: 'bill_reminders', columns: ['id','store_id','description','amount_cents','anchor_at','time_zone','frequency','interval_value','active','generation','version'], sql: `CREATE TABLE IF NOT EXISTS bill_reminders (
      id TEXT NOT NULL, store_id TEXT NOT NULL, description TEXT NOT NULL, amount_cents INTEGER NOT NULL CHECK(amount_cents BETWEEN 0 AND 999999999),
      anchor_at TEXT NOT NULL, time_zone TEXT NOT NULL, frequency TEXT NOT NULL CHECK(frequency IN ('once','daily','weekly','monthly','yearly')),
      interval_value INTEGER NOT NULL CHECK(interval_value BETWEEN 1 AND 365), active INTEGER NOT NULL CHECK(active IN (0,1)), generation INTEGER NOT NULL CHECK(generation>0), version INTEGER NOT NULL CHECK(version>0),
      PRIMARY KEY(store_id,id), FOREIGN KEY(store_id) REFERENCES instance_identity(store_id))` },
  { table: 'reminder_occurrences', columns: ['id','store_id','rule_id','description','amount_cents','scheduled_at','due_at','time_zone','generation','sequence','status','resolved_at','version'], sql: `CREATE TABLE IF NOT EXISTS reminder_occurrences (
      id TEXT NOT NULL, store_id TEXT NOT NULL, rule_id TEXT NOT NULL, description TEXT NOT NULL, amount_cents INTEGER NOT NULL CHECK(amount_cents BETWEEN 0 AND 999999999),
      scheduled_at TEXT NOT NULL, due_at TEXT NOT NULL, time_zone TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0), sequence INTEGER NOT NULL CHECK(sequence>=0),
      status TEXT NOT NULL CHECK(status IN ('pending','resolved')), resolved_at TEXT, version INTEGER NOT NULL CHECK(version>0),
      PRIMARY KEY(store_id,id), UNIQUE(store_id,rule_id,generation,sequence), FOREIGN KEY(store_id,rule_id) REFERENCES bill_reminders(store_id,id))` },
  { table: 'reminder_occurrences', columns: ['store_id','status','due_at','id'], sql: 'CREATE INDEX IF NOT EXISTS reminder_due ON reminder_occurrences(store_id,status,due_at,id)' },
] };
