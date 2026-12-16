import Database from 'better-sqlite3';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm,open,rename,unlink} from 'node:fs/promises';
import {join,resolve,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import type {PortableBackupPayload} from '../../../application/src/portable-recovery.js';
import {portableBackupInfo} from '../../../application/src/portable-recovery.js';
import type {PairedDevice,LocalGrant} from '../../../application/src/local-auth.js';
import type {SqliteStore} from './store.js';
import {inspectRecoveryDatabase} from './recovery.js';
import {readPortableBackup,writePortableBackup,portableFailure,portableBackupLimits} from '../../security/src/portable-backup-format.js';

export interface SecretProtector {protect(value:string):Promise<string>;unprotect(value:string):Promise<string>}
async function removeExportDirectory(work:string){
  if(resolve(dirname(work))!==resolve(tmpdir())||!basename(work).startsWith('venprox-export-'))throw new Error('UNSAFE_BACKUP_CLEANUP');
  await rm(work,{recursive:true,force:true});
}
const proofId=(value:string,store:string,device:string)=>{
  let c:{authorization_id:string;store_id:string;device_id:string};
  try{c=JSON.parse(Buffer.from(value.split('.')[0]!,'base64url').toString()) as typeof c;}catch{portableFailure('BACKUP_PROOFS_INVALID');}
  if(c.store_id!==store||c.device_id!==device||!c.authorization_id)portableFailure('BACKUP_PROOFS_INVALID');
  return c.authorization_id;
};
export async function exportPortableBackup(options:{store:SqliteStore;file:string;password:string;origin:string;protector:SecretProtector;receipts?:string;appVersion?:string}){
  const work=await mkdtemp(join(tmpdir(),'venprox-export-'));
  try{
    const snapshot=join(work,'snapshot.db');await options.store.backup(snapshot);
    const db=new Database(snapshot,{readonly:true,fileMustExist:true});let payload:PortableBackupPayload;
    try{
      const summary=inspectRecoveryDatabase(db,options.store.identity);
      if(!summary.sequence_valid)portableFailure('BACKUP_SEQUENCE_INVALID');
      const row=db.prepare('SELECT ciphertext FROM auth_local_device WHERE singleton=1').get() as {ciphertext:string}|undefined;
      if(!row)portableFailure('DEVICE_NOT_PAIRED','Entre online e prepare o terminal antes de exportar uma cópia portátil.');
      const device=JSON.parse(await options.protector.unprotect(row.ciphertext)) as PairedDevice;
      const proofs=new Map<string,string>();
      for(const row of db.prepare('SELECT authorization_id,ciphertext FROM sync_origin_proofs').all() as {authorization_id:string;ciphertext:string}[]){
        const signature=await options.protector.unprotect(row.ciphertext);
        if(proofId(signature,summary.store_id,summary.device_id)!==row.authorization_id)portableFailure('BACKUP_PROOFS_INVALID');
        proofs.set(row.authorization_id,signature);
      }
      for(const row of db.prepare('SELECT ciphertext FROM auth_local_grants').all() as {ciphertext:string}[]){
        const grant=JSON.parse(await options.protector.unprotect(row.ciphertext)) as LocalGrant;
        proofs.set(proofId(grant.authorization,summary.store_id,summary.device_id),grant.authorization);
      }
      for(const row of db.prepare('SELECT authorization_context FROM operation_outbox').all() as {authorization_context:string}[]){
        const c=JSON.parse(row.authorization_context) as {authorization_origin:string;authorization_id:string};
        if(c.authorization_origin==='offline'&&!proofs.has(c.authorization_id))portableFailure('ORIGIN_PROOF_REQUIRED');
      }
      const database=await readFile(snapshot);if(database.length>portableBackupLimits.database)portableFailure('BACKUP_FILE_LIMIT');
      payload={format:1,manifest:{copy_id:randomUUID(),created_at:new Date().toISOString(),app_version:options.appVersion??'0.1.0',origin:options.origin,summary,database_sha256:createHash('sha256').update(database).digest('hex')},database:database.toString('base64'),secrets:{device:{device_id:device.device_id,store_id:device.store_id,code:device.code,device_credential:device.device_credential,grant_public_key:device.grant_public_key,offline_enabled:false},proofs:[...proofs].map(([id,authorization])=>({id,authorization}))},receipts:[]};
      if(options.receipts)for(const name of await readdir(options.receipts).catch(()=>[] as string[])){
        if(!/^[a-f0-9-]{36}\.json$/.test(name))continue;
        const content=await readFile(join(options.receipts,name),'utf8');if(content.length>65536)portableFailure('BACKUP_RECEIPTS_INVALID');
        payload.receipts.push({name,content});
      }
    }finally{db.close();}
    await writePortableBackup(options.file,options.password,payload);
    return {...portableBackupInfo(payload),file_name:options.file.split(/[\\/]/).at(-1)!};
  }finally{await removeExportDirectory(work);}
}

export async function stagePortableBackup(options:{file:string;password:string;root:string;protector:(store:string,device:string)=>SecretProtector;expectedStore?:string;expectedOrigin?:string}){
  const payload=await readPortableBackup(options.file,options.password),{summary,origin}=payload.manifest;
  if(options.expectedStore&&options.expectedStore!==summary.store_id)portableFailure('RECOVERY_STORE_MISMATCH','A cópia pertence a outra loja. A instalação atual foi preservada.');
  if(options.expectedOrigin&&options.expectedOrigin!==origin)portableFailure('RECOVERY_ORIGIN_MISMATCH','O servidor da cópia é diferente do servidor desta instalação.');
  const id=randomUUID(),directory=resolve(options.root,id);await mkdir(resolve(options.root),{recursive:true,mode:0o700});await mkdir(directory,{mode:0o700});
  const path=join(directory,'terminal.db');
  try{
    await writeFile(path,Buffer.from(payload.database,'base64'),{flag:'wx',mode:0o600});
    const db=new Database(path,{fileMustExist:true});
    try{
      const actual=inspectRecoveryDatabase(db,summary);
      if(actual.fingerprint!==summary.fingerprint)portableFailure('BACKUP_CONTENT_MISMATCH');
      const protector=options.protector(summary.store_id,summary.device_id);
      const device=await protector.protect(JSON.stringify(payload.secrets.device));
      const proofs=[];for(const proof of payload.secrets.proofs){
        if(proofId(proof.authorization,summary.store_id,summary.device_id)!==proof.id)portableFailure('BACKUP_PROOFS_INVALID');
        proofs.push({id:proof.id,ciphertext:await protector.protect(proof.authorization)});
      }
      db.exec('BEGIN IMMEDIATE');
      try{
        db.prepare('DELETE FROM auth_local_grants').run();
        db.prepare('DELETE FROM auth_local_limits').run();
        db.prepare('DELETE FROM sync_origin_proofs').run();
        db.prepare('UPDATE auth_local_device SET ciphertext=? WHERE singleton=1').run(device);
        for(const proof of proofs)db.prepare('INSERT INTO sync_origin_proofs VALUES(?,?)').run(proof.id,proof.ciphertext);
        db.prepare("INSERT INTO maintenance_runs(id,store_id,kind,input_hash,status,report_json,created_at) VALUES(?,?,'recovery',?,'held',?,?)").run(id,summary.store_id,summary.fingerprint,JSON.stringify({copy_id:payload.manifest.copy_id,portable:true}),new Date().toISOString());
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
      inspectRecoveryDatabase(db,summary);
    }finally{db.close();}
    await mkdir(join(directory,'receipt-jobs'),{mode:0o700});
    for(const receipt of payload.receipts)await writeFile(join(directory,'receipt-jobs',receipt.name),receipt.content,{flag:'wx',mode:0o600});
    const state={stage_id:id,directory,path,info:portableBackupInfo(payload),status:'validated' as const};
    await atomicRecoveryJson(join(directory,'state.json'),state);return state;
  }catch(error){
    if(dirname(directory)!==resolve(options.root)||basename(directory)!==id)throw new Error('UNSAFE_RECOVERY_CLEANUP');
    await rm(directory,{recursive:true,force:true});throw error;
  }
}
export async function atomicRecoveryJson(path:string,value:unknown){return atomicRecoveryFile(path,JSON.stringify(value));}
export async function atomicRecoveryFile(path:string,value:string){
  const temporary=path+'.'+randomUUID()+'.tmp',file=await open(temporary,'wx',0o600);
  try{
    try{await file.writeFile(value);await file.sync();}finally{await file.close();}
    await rename(temporary,path);
  }finally{await unlink(temporary).catch(()=>{});}
}
