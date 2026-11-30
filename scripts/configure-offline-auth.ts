import { randomUUID, createHash } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { changeOfflinePolicy } from '../packages/application/src/offline-policy.js';
import { MysqlStore } from '../packages/infrastructure/mysql/src/store.js';
import { authUnitOfWork } from '../packages/infrastructure/mysql/src/auth-repository.js';
import { loadAuthDatabaseOptions } from '../packages/infrastructure/runtime/src/auth-config.js';
import { reportBootFailure } from '../packages/infrastructure/runtime/src/logger.js';

try {
  const days = process.argv.find(value => value.startsWith('--days='))?.slice(7);
  const expected = process.argv.find(value => value.startsWith('--expected-seconds='))?.slice(19);
  if (!['0','7'].includes(days ?? '') || !['0','604800'].includes(expected ?? '')) throw new Error('EXPLICIT_POLICY_REQUIRED');
  const storeId = process.env.STORE_ID;
  const backupRoot = process.env.AUTH_POLICY_BACKUP_DIRECTORY ?? (process.env.AUTH_SIGNING_KEY_FILE ? dirname(process.env.AUTH_SIGNING_KEY_FILE) : undefined);
  if (!storeId || !backupRoot || !isAbsolute(backupRoot)) throw new Error('PRIVATE_BACKUP_DIRECTORY_REQUIRED');
  const store = await MysqlStore.connect(loadAuthDatabaseOptions(process.env), { store_id: storeId });
  try {
    await store.assertReady(); // No initialization, migration, account creation or key rotation.
    const backup = join(backupRoot, `before-offline-policy-${randomUUID()}.json`);
    await store.backup(backup);
    const backupBytes = await readFile(backup);
    const backupHash = createHash('sha256').update(backupBytes).digest('hex');
    const envelope = JSON.parse(backupBytes.toString('utf8')) as { checksum: string; data: string };
    if (createHash('sha256').update(envelope.data).digest('hex') !== envelope.checksum) throw new Error('BACKUP_CHECKSUM_INVALID');
    const result = await changeOfflinePolicy({ storeId, unitOfWork: authUnitOfWork(store), clock: { now: () => new Date() }, ids: { generate: randomUUID } }, Number(days) * 86400, Number(expected));
    console.log(JSON.stringify({ ...result, backup_created: true, backup_verified: true, backup_sha256: backupHash, private_backup_file: backup, schema_changed: false, credentials_redacted: true }));
  } finally { await store.close(); }
} catch (error) { reportBootFailure('configure-offline-auth',error); }
