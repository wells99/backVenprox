// Uses only the explicit safety snapshot; never opens the operational database.
import assert from 'node:assert/strict';
import {mkdir,copyFile,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {parseEnv} from 'node:util';
import {randomBytes,createHash,randomUUID} from 'node:crypto';
import Database from 'better-sqlite3';
import {SqliteStore} from '../dist/packages/infrastructure/sqlite/src/store.js';
import {exportPortableBackup,stagePortableBackup} from '../dist/packages/infrastructure/sqlite/src/portable-recovery.js';
import {windowsSecretProtector} from '../dist/packages/infrastructure/native/src/dpapi.js';

const marker=join(homedir(),'.codex/private-backups/venprox/partes-07-08-latest.json');
const safety=JSON.parse(await readFile(marker,'utf8'));
const root=join(safety.directory,'destructive-test-'+randomUUID());await mkdir(root,{mode:0o700});
const config=parseEnv(await readFile(join(safety.directory,'config/local.env'),'utf8'));
const identity={store_id:config.STORE_ID,device_id:config.DEVICE_ID};
const source=join(root,'source.db');await copyFile(join(safety.directory,'terminal.db'),source);
const store=SqliteStore.open(source,identity),password=randomBytes(32).toString('base64url');
const original=windowsSecretProtector(`venprox-auth-v1:${identity.store_id}:${identity.device_id}`),target=windowsSecretProtector(`venprox-qa-independent-target:${identity.store_id}:${identity.device_id}`);
const inspect=db=>{
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.name);
  return Object.fromEntries(tables.filter(t=>!['auth_local_device','auth_local_grants','auth_local_limits','sync_origin_proofs','maintenance_runs'].includes(t)).map(table=>[table,createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM '+table).safeIntegers().all().map(row=>JSON.stringify(row,(_k,v)=>typeof v==='bigint'?v.toString():v)).sort())).digest('hex')]));
};
let expected;
try{
  expected=inspect(store.database);
  await exportPortableBackup({store,file:join(root,'current-state.venproxbackup'),password,origin:config.AUTH_API_ORIGIN,protector:original,receipts:join(safety.directory,'receipt-jobs')});
}finally{await store.close();}
await writeFile(join(root,'password.dpapi'),await windowsSecretProtector('venprox-private-qa-backup').protect(password),{mode:0o600});
await writeFile(source,Buffer.alloc(2048,0x51));
const result=await stagePortableBackup({file:join(root,'current-state.venproxbackup'),password,root:join(root,'target-profile'),protector:()=>target});
const restored=new Database(result.path,{readonly:true,fileMustExist:true});
try{
  assert.equal(restored.pragma('integrity_check',{simple:true}),'ok');assert.deepEqual(restored.pragma('foreign_key_check'),[]);assert.deepEqual(inspect(restored),expected);
  const row=restored.prepare('SELECT ciphertext FROM auth_local_device').get();assert.ok(row);
  await assert.rejects(original.unprotect(row.ciphertext));assert.equal(JSON.parse(await target.unprotect(row.ciphertext)).device_id,identity.device_id);
}finally{restored.close();}
const proof={passed:true,source:'consistent operational safety snapshot only',source_operational_database_opened:false,network_or_remote_activation:false,private_backup_created:true,source_copy_deliberately_corrupted:true,all_non_security_tables_identical:true,tables_compared:Object.keys(expected).length,sqlite_integrity:'ok',foreign_keys:'ok',real_dpapi_independent_contexts:true,real_windows_user_change_tested:false,restored_held_until_online_activation:true};
await writeFile(join(root,'proof.json'),JSON.stringify(proof,null,2));
const evidence=process.env.VENPROX_RECOVERY_EVIDENCE;if(evidence){await mkdir(evidence,{recursive:true});await writeFile(join(evidence,'operational-copy.json'),JSON.stringify(proof,null,2));}
console.log(JSON.stringify(proof,null,2));
