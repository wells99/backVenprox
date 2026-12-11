import { createConnection, type ConnectionOptions, type RowDataPacket } from 'mysql2/promise';
import { createHash, randomUUID } from 'node:crypto';
import type { AuthCrypto } from '../../../application/src/auth-ports.js';
import { rolePermissions } from '../../../domain/src/authorization.js';
import { mysqlMigrations } from '../../../../migrations/mysql/registry.js';
import type { MysqlStore } from './store.js';
import { ConfigurationError } from '../../runtime/src/config.js';

export function loadStoreBootstrap(env: NodeJS.ProcessEnv) {
  if (env.STORE_BOOTSTRAP_ENABLED !== undefined && !['true','false'].includes(env.STORE_BOOTSTRAP_ENABLED)) throw new ConfigurationError('STORE_BOOTSTRAP_ENABLED');
  if (env.STORE_BOOTSTRAP_ENABLED !== 'true') return undefined;
  if (env.REQUIRE_RESTRICTED_SQL === 'true' || env.MYSQL_AUTO_MIGRATE === 'false') throw new ConfigurationError('STORE_BOOTSTRAP_ENABLED');
  const required = (key: string) => { const value=env[key]; if(!value)throw new ConfigurationError(key); return value; };
  const token=required('AUTH_INSTALLATION_TOKEN'),expires=required('AUTH_INSTALLATION_EXPIRES');
  const name=(env.STORE_NAME_BASE64URL?Buffer.from(env.STORE_NAME_BASE64URL,'base64url').toString('utf8'):required('STORE_NAME')).trim();
  if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw new ConfigurationError('AUTH_INSTALLATION_TOKEN');
  if(!Number.isFinite(Date.parse(expires)))throw new ConfigurationError('AUTH_INSTALLATION_EXPIRES');
  if(!name || name.length>100)throw new ConfigurationError('STORE_NAME');
  const offlineTtl=Number(env.AUTH_OFFLINE_TTL_SECONDS??604800);
  if(!Number.isInteger(offlineTtl)||offlineTtl<0||offlineTtl>2592000)throw new ConfigurationError('AUTH_OFFLINE_TTL_SECONDS');
  return {token,expires:new Date(expires).toISOString(),name,offlineTtl};
}

// Explicit opt-in for NEW stores only. A separate lock serializes concurrent first boots.
// Schema migration keeps its own lock and resumable checkpoints.
export async function bootstrapStore(store: MysqlStore, options: ConnectionOptions, setup: NonNullable<ReturnType<typeof loadStoreBootstrap>>, crypto: Pick<AuthCrypto,'hashPassword'>) {
  const connection=await createConnection(options); let locked=false;
  try {
    const [lock]=await connection.query<RowDataPacket[]>("SELECT GET_LOCK(CONCAT('venprox-bootstrap-',DATABASE()),30) AS acquired");
    if(Number(lock[0]?.acquired)!==1)throw new Error('BOOTSTRAP_BUSY'); locked=true;
    const [tables]=await connection.query<RowDataPacket[]>('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()');
    const names=tables.map(row=>String(row.TABLE_NAME));
    const known=new Set(['schema_migrations',...mysqlMigrations.flatMap(m=>m.steps.map(s=>s.table))]);
    if(names.some(name=>!known.has(name)))throw new Error('BOOTSTRAP_DATABASE_NOT_EMPTY');
    if(names.includes('instance_identity')){
      const [identity]=await connection.query<RowDataPacket[]>('SELECT store_id FROM instance_identity');
      if(identity.length && identity[0]?.store_id!==store.identity.store_id)throw new Error('IDENTITY_MISMATCH');
    }
    await store.migrate();
    await connection.beginTransaction();
    const [identity]=await connection.query<RowDataPacket[]>('SELECT store_id FROM instance_identity WHERE singleton=1 FOR UPDATE');
    if(!identity.length)await connection.execute('INSERT INTO instance_identity VALUES(1,?)',[store.identity.store_id]);
    const [existing]=await connection.query<RowDataPacket[]>('SELECT activated_at FROM auth_installation WHERE store_id=? FOR UPDATE',[store.identity.store_id]);
    if(existing.length){
      // Activated installations and legacy owners are never recreated or reset.
      const [pending]=await connection.query<RowDataPacket[]>('SELECT user_id FROM auth_initial_password WHERE store_id=?',[store.identity.store_id]);
      if(!existing[0]?.activated_at && pending.length)await connection.execute('UPDATE auth_installation SET setup_hash=?,setup_expires=? WHERE store_id=?',[createHash('sha256').update(setup.token).digest('hex'),setup.expires,store.identity.store_id]);
    }else{
      if(setup.expires<=new Date().toISOString())throw new Error('BOOTSTRAP_TOKEN_EXPIRED');
      const id=randomUUID(),passwordHash=await crypto.hashPassword('admin');
      await connection.execute('INSERT INTO auth_installation VALUES(?,?,?,NULL,?,?,1)',[store.identity.store_id,createHash('sha256').update(setup.token).digest('hex'),setup.expires,setup.name,setup.offlineTtl]);
      for(const [role,permissions] of Object.entries(rolePermissions))await connection.execute('INSERT INTO auth_roles VALUES(?,?,?,1)',[store.identity.store_id,role,JSON.stringify(permissions)]);
      await connection.execute('INSERT INTO auth_users VALUES(?,?,?,?,?,?,1,1,1)',[id,store.identity.store_id,'admin','Administrador',passwordHash,'admin']);
      await connection.execute('INSERT INTO auth_initial_password VALUES(?,?,NULL)',[store.identity.store_id,id]);
    }
    await connection.commit();
  }catch(error){await connection.rollback();throw error;}
  finally{if(locked)await connection.query("SELECT RELEASE_LOCK(CONCAT('venprox-bootstrap-',DATABASE()))");await connection.end();}
}
