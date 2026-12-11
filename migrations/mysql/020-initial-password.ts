import type { Migration } from '../../packages/infrastructure/persistence/src/shared.js';

export const mysqlInitialPasswordMigration: Migration = { version: 20, steps: [{
  table: 'auth_initial_password', columns: ['store_id', 'user_id', 'changed_at'],
  sql: `CREATE TABLE IF NOT EXISTS auth_initial_password (
    store_id VARCHAR(36) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, changed_at VARCHAR(30),
    FOREIGN KEY(store_id,user_id) REFERENCES auth_users(store_id,id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
}] };
