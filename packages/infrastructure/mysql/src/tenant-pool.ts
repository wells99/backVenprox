import type { Pool, PoolConnection } from 'mysql2/promise';
import { mysqlMigrations } from '../../../../migrations/mysql/registry.js';
import { assertUuid } from '../../persistence/src/shared.js';

const tables = new Set(['schema_migrations', ...mysqlMigrations.flatMap(m => m.steps.flatMap(s => [s.table, ...(s.renameFrom ? [s.renameFrom] : [])]))]);

// An injective UUID encoding keeps every table name within MySQL's 64 character limit.
export function tenantPrefix(storeId: string) {
  assertUuid(storeId);
  return `s_${BigInt('0x' + storeId.replaceAll('-', '')).toString(36)}_`;
}

export function tenantSql(sql: string, prefix: string) {
  // Tokenize identifiers separately from literals/comments. Customer data is always bound,
  // and SQL string literals (including JSON keys and event names) must remain unchanged.
  return sql.replace(/'(?:\\.|''|[^'\\])*'|"(?:\\.|""|[^"\\])*"|--[^\r\n]*|\/\*[\s\S]*?\*\/|`[^`]*`|\b[a-zA-Z_][a-zA-Z0-9_]*\b/g, token => {
    const name = token.startsWith('`') ? token.slice(1, -1) : token;
    return tables.has(name) ? '`' + prefix + name + '`' : token;
  });
}

export function tenantPool(pool: Pool, storeId: string): Pool {
  const prefix = tenantPrefix(storeId);
  const wrap = <T extends Pool | PoolConnection>(target: T): T => new Proxy(target, {
    get(object, property) {
      if (property === 'query' || property === 'execute') return (sql: string, values?: unknown[]) => {
        if (typeof sql !== 'string') throw new Error('TENANT_SQL_STRING_REQUIRED');
        // Metadata lookups bind table names, unlike ordinary business queries.
        const bound = /information_schema\./i.test(sql) && values
          ? values.map((value, index) => index === 0 && typeof value === 'string' && tables.has(value) ? prefix + value : value)
          : values;
        return Reflect.apply(Reflect.get(object, property), object, [tenantSql(sql, prefix), bound]);
      };
      if (property === 'getConnection') return async () => wrap(await pool.getConnection());
      if (property === 'end') return async () => {}; // Only the central process owns the shared pool.
      const value: unknown = Reflect.get(object, property);
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
  return wrap(pool);
}
