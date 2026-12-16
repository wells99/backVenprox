import assert from 'node:assert/strict';
import {test} from 'node:test';
import {writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {_electron,type ElectronApplication} from 'playwright-core';
import electron from 'electron';
import {financialFixture} from './financial-fixture.js';
import {MysqlStore} from '../packages/infrastructure/mysql/src/store.js';
import {SqliteStore} from '../packages/infrastructure/sqlite/src/store.js';
import {sqliteAuthCache} from '../packages/infrastructure/sqlite/src/auth-cache.js';
import {windowsSecretProtector} from '../packages/infrastructure/native/src/dpapi.js';
import {authUnitOfWork} from '../packages/infrastructure/mysql/src/auth-repository.js';
import {provisionAuth} from '../packages/infrastructure/mysql/src/auth-provision.js';
import {AuthService} from '../packages/application/src/auth-service.js';
import {SyncService} from '../packages/application/src/sync-service.js';
import {DownloadService} from '../packages/application/src/download-service.js';
import {ReadService} from '../packages/application/src/read-service.js';
import {mysqlSyncUnitOfWork,atomicSyncPublication} from '../packages/infrastructure/mysql/src/sync.js';
import {mysqlReadUnitOfWork} from '../packages/infrastructure/mysql/src/reads.js';
import {createAuthCrypto,generateAuthKeys} from '../packages/infrastructure/security/src/crypto.js';
import {syncEnvelopeHash,syncHashValue,validateSyncPayload} from '../packages/infrastructure/security/src/sync-validation.js';
import {buildApi} from '../apps/api/src/app.js';
import {createLogger} from '../packages/infrastructure/runtime/src/logger.js';
import {createCompatibilityPolicy} from '../packages/domain/src/compatibility.js';
import {createGetCompatibility} from '../packages/application/src/get-compatibility.js';

test('pacote Electron/SQLite/HTTP: resumo completo, prévia conciliada e ranking recebido pelo IPC',{skip:!process.env.MYSQL_PASSWORD,timeout:120000},async()=>{
 const f=await financialFixture('mysql','b14_ui');assert.ok(f.store instanceof MysqlStore);
 const clock={now:()=>new Date()},keys=generateAuthKeys(),crypto=createAuthCrypto(keys.privateKey,keys.fingerprintKey),password='Cash-analytics-QA-only-123!',token=crypto.token();
 const auth=new AuthService({unitOfWork:authUnitOfWork(f.store),storeId:f.identity.store_id,clock,ids:f.deps.ids,crypto}),uow=mysqlSyncUnitOfWork(f.store);
 const sync=new SyncService({unitOfWork:uow,storeId:f.identity.store_id,clock,ids:f.deps.ids,digest:crypto.digest,hashEnvelope:syncEnvelopeHash,hashValue:syncHashValue,validatePayload:validateSyncPayload,verifyOriginSignature:s=>crypto.verifyGrant(s,crypto.publicKey()),publication:atomicSyncPublication,writesEnabled:true});
 const reads=new ReadService({unitOfWork:mysqlReadUnitOfWork(f.store),storeId:f.identity.store_id,local:false,clock,digest:crypto.digest});
 const download=new DownloadService({unitOfWork:uow,storeId:f.identity.store_id,clock,ids:f.deps.ids,digest:crypto.digest,hash:syncHashValue,bytes:v=>Buffer.byteLength(JSON.stringify(v))});
 const options={service:auth,origin:'http://127.0.0.1',secureCookies:false,sync,reads,download};
 const api=buildApi({logger:createLogger('cash-native-qa','silent'),ids:f.deps.ids,auth:options,getCompatibility:createGetCompatibility(createCompatibilityPolicy('0.1.0',[1]),'0.1.0')});
 let native:ElectronApplication|undefined;
 try{
  await provisionAuth(f.options,f.identity.store_id,crypto.digest(token),new Date(Date.now()+3600000).toISOString(),0);
  await auth.activate({installation_token:token,store_name:'Cash QA',login:'owner',name:'Operador QA',password},'qa');
  const login=await auth.login('owner',password,'qa'),invite=await auth.invitation(login.access),paired=await auth.enroll(invite.invitation_token,f.identity.device_id,'qa');
  const path=join(f.directory,'native-cash.db'),local=SqliteStore.open(path,f.identity,true);
  try{await local.migrate();await local.provisionIdentity();await sqliteAuthCache(local,windowsSecretProtector(`venprox-auth-v1:${f.identity.store_id}:${f.identity.device_id}`)).saveDevice({...paired,offline_enabled:false});}finally{await local.close();}
  const origin=await api.listen({host:'127.0.0.1',port:0});options.origin=origin;
  const bundle=process.env.VENPROX_PACKAGE_DIRECTORY,envFile=join(f.directory,'local.env');await writeFile(envFile,'QA_LOADED_FROM_FILE=true\n');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k,v])=>v!==undefined&&!k.startsWith('MYSQL_')&&!k.startsWith('AUTH_')&&!k.startsWith('LOCAL_')&&!k.startsWith('VENPROX_')&&k!=='ELECTRON_RUN_AS_NODE')) as Record<string,string>;
  native=await _electron.launch({executablePath:bundle?join(bundle,'runtime/electron/Venprox.exe'):electron as unknown as string,args:bundle?[]:[resolve('dist/apps/native/src/main.js')],env:{...env,NODE_ENV:'test',LOG_LEVEL:'silent',VENPROX_QA_HIDDEN:'true',VENPROX_NODE_PATH:process.execPath,VENPROX_UI_DATA_DIRECTORY:join(f.directory,'ui'),...(bundle?{VENPROX_LOCAL_ENV:envFile}:{}),LOCAL_DATABASE_PATH:path,STORE_ID:f.identity.store_id,DEVICE_ID:f.identity.device_id,AUTH_API_ORIGIN:origin,LOCAL_SYNC_ENABLED:'true',LOCAL_SYNC_POLL_MS:'1000'},timeout:20000});
  const page=await native.firstWindow(),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(15000);await page.evaluate('globalThis.__name=value=>value');
  await page.getByLabel('Login',{exact:true}).fill('owner');await page.getByLabel('Senha',{exact:true}).fill(password);await page.getByRole('button',{name:'Entrar',exact:true}).click();await page.getByRole('navigation',{name:'Menu principal'}).waitFor();
  const localResult=await page.evaluate(async()=>{
   const bridge=(window as unknown as {venprox:Record<string,(body:object)=>Promise<{data:Record<string,unknown>;error?:{code:string}}> >}).venprox;
   const call=async(type:string,body:object={})=>{const r=await bridge[type]!(body);if(r.error)throw Error(r.error.code);return r.data;};
   const time_zone='America/Sao_Paulo',business_date=new Intl.DateTimeFormat('en-CA',{timeZone:time_zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
   const opened=await call('cash.open',{intention_id:globalThis.crypto.randomUUID(),input:{opening_cents:1000,business_date,time_zone}}),id=(opened.session as {id:string}).id,sale_id=globalThis.crypto.randomUUID();
   await call('sales.createDraft',{intention_id:globalThis.crypto.randomUUID(),sale_id,input:{customer_id:null,note:null,discount_cents:0,items:[{id:globalThis.crypto.randomUUID(),product_id:null,description:'Venda mista QA',price_cents:200,quantity_milli:1000}]}});
   await call('sales.complete',{intention_id:globalThis.crypto.randomUUID(),input:{sale_id,session_id:id,expected_draft_version:1,expected_settings_version:1,payments:[{id:globalThis.crypto.randomUUID(),method:'cash',applied_cents:100,tendered_cents:300,change_cents:200},{id:globalThis.crypto.randomUUID(),method:'pix',applied_cents:100,tendered_cents:100,change_cents:0}]}});
   return {id,summary:await call('query.cashSummary',{id}),preview:await call('cash.previewClose',{session_id:id})};
  });
  assert.equal(localResult.summary.gross_sales_cents,200);assert.equal(localResult.summary.net_receipts_cents,200);assert.deepEqual(localResult.summary.expected_by_method,{cash:1100,credit:0,debit:0,pix:100});
  assert.deepEqual(localResult.summary.expected_by_method,(localResult.preview.preview as {expected_by_method:unknown}).expected_by_method);
  const until=Date.now()+20000;while(await f.count('sales')!==1&&Date.now()<until)await new Promise(r=>setTimeout(r,100));assert.equal(await f.count('sales'),1);
  const ranking=await page.evaluate(async()=>{const b=(window as unknown as {venprox:Record<string,(body:object)=>Promise<{data:{ranking:{scope:string;store_id:string;items:{net_sales_cents:number}[]}};error?:unknown}>>}).venprox;return b['query.cashRanking']!({});});
  assert.equal(ranking.error,undefined);assert.equal(ranking.data.ranking.scope,'server_received');assert.equal(ranking.data.ranking.store_id,f.identity.store_id);assert.equal(ranking.data.ranking.items[0]!.net_sales_cents,200);
  await page.getByRole('link',{name:'Caixa',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.cash-summary-metrics')?.textContent?.includes('2,00'));await page.locator('.cash-ranking-list li').waitFor();assert.deepEqual(errors,[]);
  const nativeWindow=await native.browserWindow(page);const png=await nativeWindow.evaluate(async w=>(await w.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString('base64'));await writeFile('artifacts/parte-06-native.png',Buffer.from(png,'base64'));
  await writeFile('artifacts/parte-06-native-analytics.json',JSON.stringify({passed:true,packaged:Boolean(bundle),local:localResult.summary,ranking:ranking.data},null,2));
 }finally{await native?.close();await api.close();await f.close();}
});
