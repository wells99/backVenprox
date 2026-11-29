import { createConnection, type ConnectionOptions, type RowDataPacket } from 'mysql2/promise';
import { ConfigurationError } from '../../runtime/src/config.js';

export function inspectRuntimeGrants(statements: string[], database: string) {
  const required = new Set(['SELECT','INSERT','UPDATE','DELETE']), seen = new Set<string>();
  const scope = '`'+database.replaceAll('`','``')+'`.*';
  let unsafe = statements.length === 0, roles = false;
  for (const statement of statements) {
    const match = /^GRANT (.+?) ON (.+?) TO /i.exec(statement);
    if (!match) {unsafe=true;roles=true;continue;}
    if (/WITH GRANT OPTION/i.test(statement)) unsafe=true;
    const privileges = match[1]!.split(',').map(p=>p.trim().toUpperCase()), target=match[2]!;
    if (privileges.length===1 && privileges[0]==='USAGE' && target==='*.*') continue;
    if (target!==scope && target!==database+'.*') unsafe=true;
    for (const privilege of privileges) {if(!required.has(privilege))unsafe=true;else if(target===scope||target===database+'.*')seen.add(privilege);}
  }
  return {runtime_sql_account_ready:!unsafe&&[...required].every(p=>seen.has(p)),unsafe_grants:unsafe,role_grants_require_review:roles,missing_explicit_dml:[...required].filter(p=>!seen.has(p))};
}
export async function assertRestrictedSql(options: ConnectionOptions) {
  const connection=await createConnection(options);
  try {
    const [rows]=await connection.query<RowDataPacket[]>('SHOW GRANTS FOR CURRENT_USER');
    if(!inspectRuntimeGrants(rows.flatMap(row=>Object.values(row).map(String)),options.database!).runtime_sql_account_ready)throw new ConfigurationError('MYSQL_RUNTIME_PRIVILEGES');
  } finally {await connection.end();}
}
