import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,copyFile,access} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {parseEnv} from 'node:util';
import Database from 'better-sqlite3';
import {stagePortableBackup,atomicRecoveryFile,atomicRecoveryJson,type SecretProtector} from '../../sqlite/src/portable-recovery.js';
import {reconcilePortableDatabase} from '../../sqlite/src/portable-reconciliation.js';
import {inspectRecoveryDatabase} from '../../sqlite/src/recovery.js';
import {openRecoveryGateway,type RecoveryGateway} from '../../security/src/recovery-gateway.js';
import {portableFailure} from '../../security/src/portable-backup-format.js';
import type {PortableBackupInfo} from '../../../application/src/portable-recovery.js';

interface State {stage_id:string;directory:string;path:string;info:PortableBackupInfo;status:'validated'|'claiming'|'activating'|'activated';candidate?:{operation_id:string;expected_version:number;ciphertext:string};previous_path?:string;result?:Awaited<ReturnType<typeof reconcilePortableDatabase>>}
export class PortableRecoveryCoordinator {
  private busy=false;
  private readonly root:string;
  constructor(readonly options:{base:string;config:string;protector:(store:string,device:string)=>SecretProtector;stop?:()=>Promise<void>;gateway?:typeof openRecoveryGateway;checkpoint?:(point:string)=>Promise<void>}){this.root=resolve(options.base,'recovery-import');}
  private async currentConfig(){try{return parseEnv(await readFile(this.options.config,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}}
  async pending(){
    let marker:{stage_id:string};try{marker=JSON.parse(await readFile(join(this.root,'current.json'),'utf8')) as typeof marker;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
    return this.load(marker.stage_id);
  }
  private async load(id:string){
    if(!/^[a-f0-9-]{36}$/.test(id))portableFailure('RECOVERY_STAGE_INVALID');
    const dir=join(this.root,id),state=JSON.parse(await readFile(join(dir,'state.json'),'utf8')) as State;
    if(state.stage_id!==id||resolve(state.directory)!==dir||resolve(state.path)!==join(dir,'terminal.db'))portableFailure('RECOVERY_STAGE_INVALID');
    return state;
  }
  private async save(state:State){await atomicRecoveryJson(join(state.directory,'state.json'),state);await atomicRecoveryJson(join(this.root,'current.json'),{stage_id:state.stage_id});}
  async inspect(file:string,password:string){
    if(this.busy)portableFailure('RECOVERY_BUSY');this.busy=true;
    try{
      const prior=await this.pending();if(prior&&prior.status!=='validated'&&prior.status!=='activated')portableFailure('RECOVERY_RESUME_REQUIRED','Há uma recuperação interrompida. Continue a mesma recuperação.');
      const config=await this.currentConfig();
      const state=await stagePortableBackup({file,password,root:this.root,protector:this.options.protector,...(config?.STORE_ID?{expectedStore:config.STORE_ID}:{}),...(config?.AUTH_API_ORIGIN?{expectedOrigin:config.AUTH_API_ORIGIN}:{})});
      await this.save(state);return this.public(state);
    }finally{this.busy=false;}
  }
  public(state:State){return {stage_id:state.stage_id,info:state.info,status:state.status,result:state.result?{summary:state.result.summary,server_received_seq:state.result.server_received_seq,recovered_server_operations:state.result.recovered_server_operations}:undefined};}
  async resume(){const state=await this.pending();return state?this.public(state):undefined;}
  async activate(id:string,login:string,password:string){
    if(this.busy)portableFailure('RECOVERY_BUSY');this.busy=true;
    let gateway:RecoveryGateway|undefined;
    try{
      const state=await this.load(id),identity=state.info.summary,protector=this.options.protector(identity.store_id,identity.device_id);
      if(state.status==='activated')return this.public(state);
      const config=await this.currentConfig();
      if(config?.STORE_ID&&config.STORE_ID!==identity.store_id)portableFailure('RECOVERY_STORE_MISMATCH');
      if(config?.AUTH_API_ORIGIN&&config.AUTH_API_ORIGIN!==state.info.origin)portableFailure('RECOVERY_ORIGIN_MISMATCH');
      gateway=await (this.options.gateway??openRecoveryGateway)(state.info.origin,identity.store_id,login,password);
      const devices=await gateway.devices(),device=devices.find(d=>d.id===identity.device_id);if(!device)portableFailure('DEVICE_NOT_FOUND');
      if(!state.candidate){state.candidate={operation_id:randomUUID(),expected_version:device.version,ciphertext:await protector.protect(randomBytes(32).toString('base64url'))};await this.save(state);}
      await this.options.stop?.();
      if(config?.LOCAL_DATABASE_PATH&&resolve(config.LOCAL_DATABASE_PATH)!==resolve(state.path)&&!state.previous_path){
        const previous=resolve(config.LOCAL_DATABASE_PATH),directory=join(state.directory,'previous-installation');await mkdir(directory,{recursive:true,mode:0o700});
        let source:Database.Database|undefined;
        try{source=new Database(previous,{readonly:true,fileMustExist:true});const before=inspectRecoveryDatabase(source,identity);
          if(BigInt(before.local_seq)>BigInt(identity.local_seq))portableFailure('RECOVERY_NEWER_LOCAL_DATA','A instalação atual tem operações posteriores a esta cópia. Gere uma cópia atual antes de substituí-la.');
          await source.backup(join(directory,'terminal.db'));
        }catch(error){
          if(error&&typeof error==='object'&&'code'in error&&error.code==='RECOVERY_NEWER_LOCAL_DATA')throw error;
          // A damaged source is preserved byte-for-byte, never opened for writes.
          for(const suffix of ['','-wal','-shm','.identity.json'])await copyFile(previous+suffix,join(directory,'source.db'+suffix)).catch(e=>{if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;});
        }finally{source?.close();}
        await copyFile(this.options.config,join(directory,'local.env'));state.previous_path=previous;await this.save(state);
      }
      const credential=await protector.unprotect(state.candidate.ciphertext);
      state.status='claiming';await this.save(state);
      let claim:Awaited<ReturnType<RecoveryGateway['claim']>>;
      try{claim=await gateway.claim(identity.device_id,{operation_id:state.candidate.operation_id,expected_version:state.candidate.expected_version,device_credential:credential,copy_id:state.info.copy_id});}
      catch(error){if(error&&typeof error==='object'&&'code'in error&&error.code==='RECOVERY_SERVER_UPGRADE_REQUIRED'){state.status='validated';await this.save(state);}throw error;}
      await this.options.checkpoint?.('after-claim');
      const paired=await protector.protect(JSON.stringify({device_id:identity.device_id,store_id:identity.store_id,code:claim.code,device_credential:credential,grant_public_key:claim.grant_public_key,offline_enabled:false}));
      const db=new Database(state.path,{fileMustExist:true});try{db.prepare('UPDATE auth_local_device SET ciphertext=? WHERE singleton=1').run(paired);}finally{db.close();}
      state.result=await reconcilePortableDatabase(state.path,identity,gateway,protector);
      state.status='activating';await this.save(state);await this.options.checkpoint?.('after-reconciliation');
      const key=join(this.options.base,'keys','backup-recovered-'+id+'.key');await mkdir(dirname(key),{recursive:true,mode:0o700});
      if(!await access(key).then(()=>true,()=>false))await writeFile(key,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
      const values={NODE_ENV:'production',LOG_LEVEL:'info',STORE_ID:identity.store_id,DEVICE_ID:identity.device_id,AUTH_API_ORIGIN:state.info.origin,LOCAL_DATABASE_PATH:state.path,LOCAL_SYNC_ENABLED:'true',BACKUP_INTERVAL_HOURS:'24',RECOVERY_KEY_FILE:key,LOCAL_BACKUP_DIRECTORY:join(state.directory,'backups'),LOCAL_RECOVERY_DIRECTORY:join(state.directory,'recovery')};
      const activating=new Database(state.path,{fileMustExist:true});try{
        activating.prepare("UPDATE maintenance_runs SET status='released',report_json=? WHERE id=? AND kind='recovery'").run(JSON.stringify(state.result),id);
        if(activating.pragma('integrity_check',{simple:true})!=='ok'||(activating.pragma('foreign_key_check') as unknown[]).length)portableFailure('RECOVERY_DATABASE_INVALID');
        activating.pragma('wal_checkpoint(TRUNCATE)');
      }finally{activating.close();}
      await mkdir(dirname(this.options.config),{recursive:true,mode:0o700});
      await atomicRecoveryFile(this.options.config,Object.entries(values).map(([k,v])=>k+'='+JSON.stringify(v.replaceAll('\\','/'))).join('\n')+'\n');
      await this.options.checkpoint?.('after-config');
      if(state.previous_path)await atomicRecoveryJson(state.previous_path+'.retired',{recovered_to:state.path,stage_id:id,retired_at:new Date().toISOString()});
      state.status='activated';await this.save(state);return this.public(state);
    }finally{await gateway?.close();this.busy=false;}
  }
}
