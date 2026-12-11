import { openSync,closeSync,writeFileSync } from 'node:fs';
import { activateRecoveredCopy } from '../../../packages/infrastructure/sqlite/src/recovery-promotion.js';
import { readFile,writeFile,mkdir,unlink,realpath,stat } from 'node:fs/promises';
import { isAbsolute,join,dirname,relative } from 'node:path';
import { randomUUID,randomBytes } from 'node:crypto';
import { SqliteStore } from '../../../packages/infrastructure/sqlite/src/store.js';
import { MysqlStore } from '../../../packages/infrastructure/mysql/src/store.js';
import { sqliteRecoveryPort } from '../../../packages/infrastructure/sqlite/src/recovery.js';
import { backupKey,encryptBackup,backupFailure } from '../../../packages/infrastructure/security/src/backup-crypto.js';
import { validateLegacy,legacyHash,legacyId } from '../../../packages/infrastructure/security/src/legacy-validation.js';
import { loadLocalConfig } from '../../../packages/infrastructure/runtime/src/config.js';
import { loadAuthDatabaseOptions,loadAuthConfig } from '../../../packages/infrastructure/runtime/src/auth-config.js';
import { reportBootFailure } from '../../../packages/infrastructure/runtime/src/logger.js';
import { LegacyImportService,type ImportResult } from '../../../packages/application/src/legacy-import.js';
import { CatalogService } from '../../../packages/application/src/catalog-service.js';
import { StockService } from '../../../packages/application/src/stock-service.js';
import { AuthService } from '../../../packages/application/src/auth-service.js';
import { LocalAuthService } from '../../../packages/application/src/local-auth.js';
import { createAuthCrypto,generateAuthKeys } from '../../../packages/infrastructure/security/src/crypto.js';
import { authUnitOfWork } from '../../../packages/infrastructure/mysql/src/auth-repository.js';
import { mysqlBusinessUnitOfWork } from '../../../packages/infrastructure/mysql/src/business.js';
import { sqliteBusinessUnitOfWork } from '../../../packages/infrastructure/sqlite/src/business.js';
import { mysqlMaintenance } from '../../../packages/infrastructure/mysql/src/maintenance.js';
import { sqliteMaintenance } from '../../../packages/infrastructure/sqlite/src/maintenance.js';
import { sqliteAuthCache } from '../../../packages/infrastructure/sqlite/src/auth-cache.js';
import { windowsSecretProtector } from '../../../packages/infrastructure/native/src/dpapi.js';
import { identityGateway } from '../../../packages/infrastructure/security/src/identity-gateway.js';
import { businessHash } from '../../../packages/infrastructure/persistence/src/business-repository.js';
import { normalizeLoginKey } from '../../../packages/contracts/src/common.js';
const clock={now:()=>new Date()},ids={generate:randomUUID},required=(key:string)=>{const value=process.env[key];if(!value)throw backupFailure('CONFIGURATION_REQUIRED_'+key);return value;};
function printImportResult(result:ImportResult){console.log(JSON.stringify(result));if(result.rejected)process.exitCode=2;}
let local:SqliteStore|undefined,remote:MysqlStore|undefined;
try{
 const mode=process.argv[2];
 if(mode==='init-key'){const file=required('RECOVERY_KEY_FILE');if(!isAbsolute(file))throw backupFailure('BACKUP_KEY_INVALID');await mkdir(dirname(file),{recursive:true,mode:0o700});await writeFile(file,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});console.log(JSON.stringify({key_created:true,key_printed:false,external_key_escrow:'required'}));}
 else if(mode==='enroll'){
  const c=loadLocalConfig(process.env);local=SqliteStore.open(c.databasePath,c.identity!);local.assertReady();
  const cache=sqliteAuthCache(local,windowsSecretProtector(`venprox-auth-v1:${c.identity!.store_id}:${c.identity!.device_id}`));
  if(!await cache.device()){const keys=generateAuthKeys(),auth=new LocalAuthService({storeId:c.identity!.store_id,deviceId:c.identity!.device_id,cache,gateway:identityGateway(required('AUTH_API_ORIGIN'),c.identity!.store_id),crypto:createAuthCrypto(keys.privateKey,keys.fingerprintKey),clock});await auth.enroll(required('AUTH_SETUP_INVITATION'));}
  console.log(JSON.stringify({paired:true}));
 }
 else if(mode==='import-dry-run'||mode==='import-apply'){
  const source=required('IMPORT_FILE');if((await stat(source)).size>16*1024*1024)throw backupFailure('IMPORT_FILE_TOO_LARGE');const file=validateLegacy(JSON.parse(await readFile(source,'utf8'))),hash=legacyHash(file);
  if(mode==='import-dry-run'){console.log(JSON.stringify({mode,batch_id:file.batch_id,input_hash:hash,rows:file.rows.length,kinds:Object.fromEntries(['category','product','customer','opening_stock'].map(k=>[k,file.rows.filter(r=>r.kind===k).length])),database_modified:false,provider_mapping:'standard_json_only',legacy_debt:'requires_B15'}));}
  else {
   if(process.argv[3]!==hash)throw backupFailure('IMPORT_CONFIRMATION_MISMATCH');
   const login=normalizeLoginKey(required('IMPORT_LOGIN')),password=required('IMPORT_PASSWORD'),stock=file.rows[0]!.kind==='opening_stock';
   if(stock){const c=loadLocalConfig(process.env);local=SqliteStore.open(c.databasePath,c.identity!);local.assertReady();const cache=sqliteAuthCache(local,windowsSecretProtector(`venprox-auth-v1:${c.identity!.store_id}:${c.identity!.device_id}`)),keys=generateAuthKeys(),auth=new LocalAuthService({storeId:c.identity!.store_id,deviceId:c.identity!.device_id,cache,gateway:identityGateway(required('AUTH_API_ORIGIN'),c.identity!.store_id),crypto:createAuthCrypto(keys.privateKey,keys.fingerprintKey),clock}),{context}=await auth.loginOnline(login,password),service=new StockService({unitOfWork:sqliteBusinessUnitOfWork(local),storeId:c.identity!.store_id,deviceId:c.identity!.device_id,local:true,remoteWritesEnabled:false,clock,ids,hash:businessHash});
    try{const importer=new LegacyImportService({...sqliteMaintenance(local),hash:legacyHash,id:legacyId,apply:async(ctx,row,intention)=>{if(row.kind!=='opening_stock')throw backupFailure('IMPORT_LOCAL_STOCK_ONLY');await service.registerEntry(ctx,intention,{...row.data,kind:'opening',reason:'Importação de saldo inicial identificada'});return row.data.product_id;}},c.identity!.store_id,()=>clock.now().toISOString());printImportResult(await importer.apply(context,file,hash));}finally{await auth.logout();}
   }else{const settings=loadAuthConfig(process.env);remote=await MysqlStore.connect(settings.mysql,{store_id:settings.storeId});await remote.assertReady();const auth=new AuthService({unitOfWork:authUnitOfWork(remote),storeId:settings.storeId,clock,ids,crypto:createAuthCrypto(settings.privateKey,settings.fingerprintKey)}),session=await auth.login(login,password,'maintenance-cli');try{const db=remote,importer=new LegacyImportService({...mysqlMaintenance(db),hash:legacyHash,id:legacyId,apply:async(ctx,row,intention,entityId)=>{const catalog=new CatalogService({unitOfWork:mysqlBusinessUnitOfWork(db),storeId:settings.storeId,deviceId:legacyId('import-agent:'+settings.storeId),local:false,remoteWritesEnabled:true,clock,ids:{generate:()=>entityId},hash:businessHash});const result=row.kind==='product'?await catalog.createProduct(ctx,intention,row.data):row.kind==='category'?await catalog.createCategory(ctx,intention,row.data):row.kind==='customer'?await catalog.createCustomer(ctx,intention,row.data):undefined;if(!result)throw backupFailure('IMPORT_REMOTE_CATALOG_ONLY');return String((result as {id:string}).id);}},settings.storeId,()=>clock.now().toISOString());printImportResult(await importer.apply(session.context,file,hash));}finally{await auth.logout(session.access);}}
  }
 }else if(mode==='remote-backup'){
  const options=loadAuthDatabaseOptions(process.env),store_id=required('STORE_ID'),root=required('REMOTE_BACKUP_DIRECTORY');if(!isAbsolute(root))throw backupFailure('BACKUP_PATH_INVALID');await mkdir(root,{recursive:true,mode:0o700});const keyFile=await realpath(required('RECOVERY_KEY_FILE')),base=await realpath(root),keyRelative=relative(base,keyFile);if(!keyRelative.startsWith('..')&&!isAbsolute(keyRelative))throw backupFailure('BACKUP_KEY_MUST_BE_SEPARATE');const key=await backupKey(keyFile),id=randomUUID(),dir=join(base,id);await mkdir(dir,{mode:0o700});remote=await MysqlStore.connect(options,{store_id});await remote.assertReady();const plain=join(dir,'snapshot.tmp.json');try{await remote.backup(plain);const descriptor={format:1,kind:'mysql',copy_id:id,store_id,created_at:new Date().toISOString(),schema_version:(await remote.status()).schema_version},sealed=await encryptBackup(plain,join(dir,'payload.enc'),key,descriptor);await writeFile(join(dir,'manifest.json'),JSON.stringify({descriptor,sealed}),{flag:'wx',mode:0o600});await remote.unitOfWork((c)=>c).run(async c=>{await c.query("INSERT INTO maintenance_runs VALUES(?,?,'remote_backup',?,'prepared',?,?)",[id,store_id,sealed.sha256,JSON.stringify({encrypted:true,restore_verified:false,external_copy_state:'unknown'}),descriptor.created_at]);});console.log(JSON.stringify({copy_id:id,status:'prepared',encrypted:true,restore_verified:false,external_copy_state:'unknown'}));}finally{key.fill(0);await unlink(plain).catch(()=>{});}
 }else if(['inspect','backup','validate','report','provision','activate'].includes(mode??'')){
  const c=loadLocalConfig(process.env);if(mode==='activate'&&process.argv.includes('--source-unavailable')){
   if(process.argv[4]!=='--retire-original')throw backupFailure('ORIGINAL_RETIREMENT_REQUIRED');const source=await realpath(c.databasePath).catch(async()=>join(await realpath(dirname(c.databasePath)),c.databasePath.split(/[\\/]/).at(-1)!)),lock=source+'.owner.lock',fd=openSync(lock,'wx',0o600);writeFileSync(fd,String(process.pid));try{const root=process.env.LOCAL_BACKUP_DIRECTORY??join(dirname(c.databasePath),'backups'),work=process.env.LOCAL_RECOVERY_DIRECTORY??join(dirname(c.databasePath),'recovery'),port=sqliteRecoveryPort(c.identity!,root,process.env.RECOVERY_KEY_FILE,work);if(!await readFile(source+'.retired').catch(()=>undefined))await port.validate(process.argv[3]??'');console.log(JSON.stringify(await activateRecoveredCopy({path:source,identity:c.identity!},root,work,process.argv[3]??'',required('AUTH_API_ORIGIN'),true)));}finally{closeSync(fd);await unlink(lock);}
  }else {if(mode==='provision'&&process.argv[3]!=='--new-terminal')throw backupFailure('EXPLICIT_NEW_TERMINAL_REQUIRED');local=SqliteStore.open(c.databasePath,c.identity!,mode==='provision',mode==='activate');if(mode==='provision'){await local.migrate();await local.provisionIdentity();console.log(JSON.stringify({provisioned:true,existing_database_overwritten:false}));}else{local.assertReady();const port=sqliteRecoveryPort(local,process.env.LOCAL_BACKUP_DIRECTORY??join(dirname(c.databasePath),'backups'),process.env.RECOVERY_KEY_FILE,process.env.LOCAL_RECOVERY_DIRECTORY??join(dirname(c.databasePath),'recovery'));if(mode==='activate'){if(process.argv[4]!=='--retire-original')throw backupFailure('ORIGINAL_RETIREMENT_REQUIRED');if(!await readFile(local.path+'.retired').catch(()=>undefined))await port.validate(process.argv[3]??'');console.log(JSON.stringify(await activateRecoveredCopy(local,process.env.LOCAL_BACKUP_DIRECTORY??join(dirname(c.databasePath),'backups'),process.env.LOCAL_RECOVERY_DIRECTORY??join(dirname(c.databasePath),'recovery'),process.argv[3]??'',required('AUTH_API_ORIGIN'))));}else{const report=mode==='inspect'?await port.inspect():mode==='backup'?await port.prepare():mode==='validate'?await port.validate(process.argv[3]??''):await port.report(process.argv[3]??'');console.log(JSON.stringify(report));}}}
 }else throw backupFailure('MAINTENANCE_COMMAND_INVALID');
}catch(error){reportBootFailure('maintenance',error);}finally{await local?.close();await remote?.close();}
