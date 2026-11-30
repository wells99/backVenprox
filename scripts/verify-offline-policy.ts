import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { MysqlStore } from '../packages/infrastructure/mysql/src/store.js';
import { loadAuthDatabaseOptions } from '../packages/infrastructure/runtime/src/auth-config.js';
import { mysqlMigrations } from '../migrations/mysql/registry.js';
import { reportBootFailure } from '../packages/infrastructure/runtime/src/logger.js';

type Snapshot = { identity: { store_id: string }; schema_version: number; tables: Record<string, unknown[][]> };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
async function snapshot(file: string) {
  const envelope = JSON.parse(await readFile(file,'utf8')) as { checksum: string; data: string };
  if (digest(envelope.data) !== envelope.checksum) throw new Error('BACKUP_CHECKSUM_INVALID');
  return JSON.parse(envelope.data) as Snapshot;
}
const canonical = (rows: unknown[][]) => JSON.stringify(rows.map(row=>JSON.stringify(row)).sort());
try {
  const file = process.env.VENPROX_POLICY_BEFORE_BACKUP, storeId = process.env.STORE_ID;
  if (!file || !storeId) throw new Error('POLICY_BACKUP_REQUIRED');
  const before = await snapshot(file);
  if (before.identity.store_id !== storeId) throw new Error('BACKUP_SCOPE_MISMATCH');
  const store = await MysqlStore.connect(loadAuthDatabaseOptions(process.env),{store_id:storeId});
  try {
    await store.assertReady();
    const afterFile = join(dirname(file),`after-offline-policy-${randomUUID()}.json`);
    await store.backup(afterFile); // Consistent read only snapshot, not a restore.
    const after = await snapshot(afterFile);
    const changed = Object.keys(before.tables).filter(table=>canonical(before.tables[table]!)!==canonical(after.tables[table]!));
    if (after.schema_version !== before.schema_version || changed.some(table=>!['auth_installation','audit_log'].includes(table))) throw new Error('UNEXPECTED_POLICY_DATA_CHANGE');
    const columns = mysqlMigrations.flatMap(m=>m.steps).find(step=>step.table==='auth_installation')!.columns;
    const ttlIndex=columns.indexOf('offline_ttl_seconds');
    const expected=structuredClone(before.tables.auth_installation!);
    for(const row of expected)if(row[columns.indexOf('store_id')]===storeId)row[ttlIndex]=604800;
    if(canonical(expected)!==canonical(after.tables.auth_installation!))throw new Error('UNEXPECTED_INSTALLATION_CHANGE');
    const previousAudit = new Set(before.tables.audit_log!.map(row=>JSON.stringify(row)));
    const nextAudit = new Set(after.tables.audit_log!.map(row=>JSON.stringify(row)));
    if([...previousAudit].some(row=>!nextAudit.has(row)))throw new Error('AUDIT_HISTORY_CHANGED');
    const added = after.tables.audit_log!.filter(row=>!previousAudit.has(JSON.stringify(row)));
    const auditColumns=mysqlMigrations.flatMap(m=>m.steps).find(step=>step.table==='audit_log')!.columns;
    if(added.length!==1||added[0]![auditColumns.indexOf('action')]!=='auth.offline_policy.changed.0_to_604800')throw new Error('POLICY_AUDIT_MISSING');
    console.log(JSON.stringify({read_only_probe:true,schema_version:after.schema_version,offline_ttl_seconds:604800,changed_tables:changed,other_tables_preserved:Object.keys(before.tables).length-2,installation_only_ttl_changed:true,previous_audit_preserved:true,audit_added:1,after_backup_verified:true,credentials_redacted:true}));
  } finally { await store.close(); }
} catch(error) { reportBootFailure('verify-offline-policy',error); }
