import { createHash, randomUUID } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { rolePermissions } from '../../../domain/src/authorization.js';
import { createAuthCrypto } from '../../security/src/crypto.js';
import { MysqlStore } from './store.js';
import { tenantPool } from './tenant-pool.js';
import { ApplicationError } from '../../../application/src/application-error.js';

export interface CentralStoreSettings {
  storeId: string; name: string; token: string; expires: string;
  privateKey: string; fingerprintKey: string; origin: string;
}

export async function prepareCentralStore(pool: Pool, settings: CentralStoreSettings) {
  const store = await MysqlStore.shared(pool, { store_id: settings.storeId });
  // The provider may close idle connections after 20 seconds. Migrations can
  // take longer, so acquire the bootstrap connection only when DDL is done.
  // migrate() owns the schema lock; the following lock serializes bootstrap.
  await store.migrate();
  const connection = await tenantPool(pool, settings.storeId).getConnection();
  let locked = false;
  try {
    const [lock] = await connection.query<RowDataPacket[]>('SELECT GET_LOCK(?,30) AS acquired', ['vpx-central-' + settings.storeId]);
    if (Number(lock[0]?.acquired) !== 1) throw new Error('CENTRAL_STORE_BUSY');
    locked = true;
    await connection.beginTransaction();
    const [identity] = await connection.query<RowDataPacket[]>('SELECT store_id FROM instance_identity WHERE singleton=1 FOR UPDATE');
    if (!identity.length) await connection.execute('INSERT INTO instance_identity VALUES(1,?)', [settings.storeId]);
    const [existing] = await connection.query<RowDataPacket[]>('SELECT activated_at FROM auth_installation WHERE store_id=? FOR UPDATE', [settings.storeId]);
    const digest = createHash('sha256').update(settings.token).digest('hex');
    if (!existing.length) {
      const user = randomUUID(), crypto = createAuthCrypto(settings.privateKey, settings.fingerprintKey);
      await connection.execute('INSERT INTO auth_installation VALUES(?,?,?,NULL,?,?,1)', [settings.storeId, digest, settings.expires, settings.name, 604800]);
      for (const [role, permissions] of Object.entries(rolePermissions)) await connection.execute('INSERT INTO auth_roles VALUES(?,?,?,1)', [settings.storeId, role, JSON.stringify(permissions)]);
      await connection.execute('INSERT INTO auth_users VALUES(?,?,?,?,?,?,1,1,1)', [user, settings.storeId, 'admin', 'Administrador', await crypto.hashPassword('admin'), 'admin']);
      await connection.execute('INSERT INTO auth_initial_password VALUES(?,?,NULL)', [settings.storeId, user]);
    } else if (!existing[0]?.activated_at) {
      await connection.execute('UPDATE auth_installation SET setup_hash=?,setup_expires=?,store_name=? WHERE store_id=?', [digest, settings.expires, settings.name, settings.storeId]);
    }
    await connection.commit();
    return store;
  } catch (error) { await connection.rollback(); throw error; }
  finally {
    if (locked) await connection.query('SELECT RELEASE_LOCK(?)', ['vpx-central-' + settings.storeId]);
    connection.release();
  }
}

// The activation receipt, registry status and consumed token share one transaction.
// A lost response can be retried by the SAME new installation without reopening setup.
export async function activateCentralStore(store: MysqlStore, token: string, installationId: string) {
  return store.unitOfWork((connection, core) => ({connection, core})).run(async ({connection, core}) => {
    const storeId = store.identity.store_id, hash = createHash('sha256').update(token).digest('hex');
    const [receipts] = await connection.query<RowDataPacket[]>('SELECT request_id,token_hash FROM panel_activations WHERE store_id=? FOR UPDATE', [storeId]);
    if (receipts.length) {
      if (receipts[0]?.request_id !== installationId || receipts[0]?.token_hash !== hash) throw new ApplicationError('ACTIVATION_ALREADY_USED', 'Este código já foi usado. Solicite um convite para outro computador.', 'conflict');
      return {ok:true};
    }
    const [rows] = await connection.query<RowDataPacket[]>('SELECT * FROM auth_installation WHERE store_id=? FOR UPDATE', [storeId]);
    const installation = rows[0], now = new Date().toISOString();
    if (!installation || installation.activated_at || String(installation.setup_expires) <= now || installation.setup_hash !== hash) throw new ApplicationError('ACTIVATION_INVALID', 'Código inválido, expirado ou já utilizado.', 'forbidden');
    await connection.execute('UPDATE auth_installation SET activated_at=?,setup_hash=? WHERE store_id=?', [now, '', storeId]);
    await connection.execute('INSERT INTO panel_activations(store_id,request_id,token_hash,activated_at) VALUES(?,?,?,?)', [storeId, installationId, hash, now]);
    await connection.execute("UPDATE panel_stores SET status='active',revision=revision+1,updated_at=? WHERE id=?", [now, storeId]);
    await core.audit.append({operation_id:randomUUID(),store_id:storeId,device_id:installationId,occurred_at:now,action:'setup.central_activated',authorization_id:storeId,authorization_origin:'setup'});
    return {ok:true};
  });
}
