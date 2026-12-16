import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile,access} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {_electron} from 'playwright-core';
import electron from 'electron';
import {syncFixture} from '../tests/sync-fixture.ts';
import {buildApi} from '../apps/api/src/app.ts';
import {createLogger} from '../packages/infrastructure/runtime/src/logger.ts';
import {SyncService} from '../packages/application/src/sync-service.ts';
import {DownloadService} from '../packages/application/src/download-service.ts';
import {mysqlSyncUnitOfWork,atomicSyncPublication} from '../packages/infrastructure/mysql/src/sync.ts';
import {sqliteAuthCache} from '../packages/infrastructure/sqlite/src/auth-cache.ts';
import {sqliteLocalSyncUnitOfWork} from '../packages/infrastructure/sqlite/src/local-sync.ts';
import {LocalSyncService} from '../packages/application/src/local-sync-service.ts';
import {syncHashValue,syncEnvelopeHash} from '../packages/infrastructure/security/src/sync-validation.ts';
import {windowsSecretProtector} from '../packages/infrastructure/native/src/dpapi.ts';

const output=resolve(process.env.VENPROX_RECOVERY_EVIDENCE??'artifacts/portable-native');await mkdir(output,{recursive:true});
const f=await syncFixture('b18'),sourceBase=join(f.directory,'source-user'),targetBase=join(f.directory,'replacement-user');
const nativeProtector=windowsSecretProtector(`venprox-auth-v1:${f.identity.store_id}:${f.identity.device_id}`);
const remote=new SyncService({...f.deps,clock:f.businessDeps.clock,publication:atomicSyncPublication});
const download=new DownloadService({unitOfWork:mysqlSyncUnitOfWork(f.store),storeId:f.identity.store_id,clock:f.businessDeps.clock,ids:f.deps.ids,hash:syncHashValue,digest:f.crypto.digest,bytes:v=>Buffer.byteLength(JSON.stringify(v))});
const http={service:f.auth,origin:'http://127.0.0.1',secureCookies:false,sync:remote,download};
const api=buildApi({environment:'production',logger:createLogger('portable-native-qa','silent'),ids:f.deps.ids,auth:http,getCompatibility:()=>({backend_version:'0.1.0',minimum_app_version:'0.1.0',supported_protocol_versions:[1]})});
let delayLogin=false,holdingLogin=false,warmingRetry=false,coldStartAt=0,coldEndAt=0,application;
api.addHook('onResponse',async(request,reply)=>{if(request.url.startsWith('/api/v1/auth/'))console.log('QA identity HTTP',request.url,reply.statusCode);});
const coldDelay=Number(process.env.VENPROX_QA_COLD_START_MS??125000),password='Portable-native-test-234!';
api.addHook('onRequest',async(request,reply)=>{if(delayLogin&&request.url==='/api/v1/auth/login'){if(!warmingRetry){warmingRetry=true;return reply.code(503).send({error:{code:'SERVICE_UNAVAILABLE',message:'Waking up',field_errors:[],retryable:true,request_id:'qa'}});}delayLogin=false;holdingLogin=true;coldStartAt=performance.now();console.log('QA cold-start holding login for',coldDelay,'ms');await new Promise(done=>setTimeout(done,coldDelay));coldEndAt=performance.now();holdingLogin=false;console.log('QA cold-start hold completed in',coldEndAt-coldStartAt,'ms');}});
const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(MYSQL_|AUTH_|LOCAL_|VENPROX_|ELECTRON_|RECOVERY_)/.test(key)));
const bundle=process.env.VENPROX_PACKAGE_DIRECTORY;
const launch=async(base,config,settings,setup=false)=>_electron.launch({executablePath:bundle?join(bundle,'runtime/electron/Venprox.exe'):electron,args:bundle?[]:[resolve('dist/apps/native/src/main.js')],env:{...clean,...settings,LOCALAPPDATA:join(base,'profile'),...(setup?{}:{VENPROX_LOCAL_ENV:config}),VENPROX_RECOVERY_BASE:base,VENPROX_NODE_PATH:process.execPath,VENPROX_UI_DATA_DIRECTORY:join(base,'interface'),VENPROX_NEEDS_SETUP:String(setup),VENPROX_QA_HIDDEN:'true',LOG_LEVEL:'silent'},timeout:30000});
async function capture(page,name){const handle=await application.browserWindow(page);await writeFile(join(output,name),Buffer.from(await handle.evaluate(async win=>(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString('base64')),'base64'));}
try{
  await api.listen({host:'127.0.0.1',port:0});http.origin='http://127.0.0.1:'+api.server.address().port;
  // The cold start happens before Render's API handles a request. Keep this
  // QA socket alive so the API's normal 10s idle guard cannot bypass the hold
  // by disconnecting and allowing a second, already-warm request through.
  api.server.setTimeout(0);api.server.requestTimeout=0;
  assert.ok((await remote.push(f.device.credential,f.events.slice(0,3))).items.every(r=>r.status==='applied'));
  f.businessDeps.clock.now=()=>new Date();
  await sqliteAuthCache(f.local,nativeProtector).saveDevice({store_id:f.identity.store_id,device_id:f.identity.device_id,code:f.device.code,device_credential:f.device.credential,grant_public_key:f.crypto.publicKey(),offline_enabled:false});
  await new LocalSyncService({unitOfWork:sqliteLocalSyncUnitOfWork(f.local),storeId:f.identity.store_id,deviceId:f.identity.device_id,clock:f.businessDeps.clock,ids:f.deps.ids,hashEnvelope:syncEnvelopeHash,validateEnvelope:()=>true,validateReceipt:()=>true,random:()=>.5}).initialize();
  await mkdir(join(sourceBase,'config'),{recursive:true});
  const config=join(sourceBase,'config','local.env'),settings={STORE_ID:f.identity.store_id,DEVICE_ID:f.identity.device_id,AUTH_API_ORIGIN:http.origin,LOCAL_DATABASE_PATH:f.local.path,LOCAL_SYNC_ENABLED:'false',NODE_ENV:'test',LOG_LEVEL:'silent'};
  await writeFile(config,Object.entries(settings).map(([k,v])=>k+'='+JSON.stringify(v.replaceAll('\\','/'))).join('\n')+'\n');
  await f.local.close();
  application=await launch(sourceBase,config,settings);
  let page=await application.firstWindow();page.setDefaultTimeout(30000);
  await page.getByLabel('Login',{exact:true}).fill('owner');await page.getByLabel('Senha',{exact:true}).fill('Sync-test-only-password-123!');await page.getByRole('button',{name:'Entrar',exact:true}).click();
  try{await page.locator('nav.navigation').waitFor();}catch(error){console.log('Native auth error:',await page.evaluate(async()=>{const r=await window.venprox['auth.loginOnline']({login:'owner',password:'Sync-test-only-password-123!'});return r.error;}));throw error;}await page.evaluate(()=>{location.hash='/configuracoes/recuperacao';});
  await page.getByRole('heading',{name:'Cópias e recuperação',exact:true}).waitFor();
  const file=join(f.directory,'native.venproxbackup');
  await application.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},file);
  await page.getByLabel('Senha de recuperação',{exact:true}).fill(password);await page.getByLabel('Confirmar senha de recuperação',{exact:true}).fill('Different-password-234!');await page.getByRole('button',{name:'Salvar arquivo de backup',exact:true}).click();await page.getByRole('alert').getByText('As senhas de recuperação devem ser iguais.').waitFor();
  assert.equal(await access(file).then(()=>true,()=>false),false);
  await page.getByLabel('Confirmar senha de recuperação',{exact:true}).fill(password);await page.getByRole('button',{name:'Salvar arquivo de backup',exact:true}).click();
  await page.getByRole('status').filter({hasText:'salvo e verificado'}).waitFor({timeout:90000});await capture(page,'backup-exportado.png');
  assert.equal(await page.getByLabel('Senha de recuperação',{exact:true}).inputValue(),'');
  const saved=await readFile(file);assert.equal(saved.subarray(0,8).toString(),'VPXBK001');
  await application.close();application=undefined;
  await mkdir(join(targetBase,'config'),{recursive:true});const targetConfig=join(targetBase,'profile','Venprox','config','local.env');
  application=await launch(targetBase,targetConfig,{},true);page=await application.firstWindow();page.setDefaultTimeout(30000);
  await page.getByRole('button',{name:'Restaurar backup',exact:true}).waitFor();
  const opened=application.waitForEvent('window');await page.getByRole('button',{name:'Restaurar backup',exact:true}).click();const wizard=await opened;wizard.setDefaultTimeout(30000);
  await wizard.getByRole('heading',{name:'Recuperar dados',exact:true}).waitFor();
  assert.equal(await wizard.evaluate(()=>typeof window.venprox),'undefined');
  assert.equal((await wizard.evaluate(password=>window.venproxRecovery.command({type:'inspect',password,file:'C:/arbitrary'}),password)).ok,false);
  await application.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},file);
  await wizard.getByRole('button',{name:'Selecionar arquivo de recuperação',exact:true}).click();await wizard.locator('#file-name').getByText('native.venproxbackup',{exact:true}).waitFor();
  await wizard.getByLabel('Senha do arquivo',{exact:true}).fill('Wrong-password-234!');await wizard.getByRole('button',{name:'Conferir cópia',exact:true}).click();await wizard.locator('#status[data-error=true]').waitFor();
  await wizard.getByLabel('Senha do arquivo',{exact:true}).fill(password);await wizard.getByRole('button',{name:'Conferir cópia',exact:true}).click();await wizard.getByLabel('Usuário da loja',{exact:true}).waitFor({timeout:60000});
  await capture(wizard,'backup-conferido.png');
  await wizard.getByLabel('Usuário da loja',{exact:true}).fill('owner');await wizard.getByLabel('Senha da loja',{exact:true}).fill('Sync-test-only-password-123!');await wizard.locator('#confirm').check();
  delayLogin=true;const started=performance.now();await wizard.evaluate(()=>document.getElementById('activate').requestSubmit());
  await wizard.getByText(/A primeira conexão pode levar cerca de 2 minutos/).waitFor();
  if(coldDelay>35000){await new Promise(done=>setTimeout(done,35000));assert.equal(holdingLogin,true,'server must still be waking up at 35 seconds');assert.equal(wizard.isClosed(),false);console.log('Cold-start QA: HTTP response still pending after 35 seconds.');}
  await wizard.getByRole('heading',{name:'Dados recuperados',exact:true}).waitFor({timeout:coldDelay+90000});
  const elapsed=performance.now()-started;console.log('QA final timing',JSON.stringify({elapsed,server_hold_ms:coldEndAt-coldStartAt,holdingLogin}));assert.equal(holdingLogin,false,'recovery must wait for the HTTP response');assert.ok(coldEndAt-coldStartAt>=coldDelay-1000,'server delay must actually elapse');assert.ok(elapsed>=coldDelay-1000,'UI must wait for the delayed server response');await capture(wizard,'dados-recuperados.png');
  const restored=parseEnv(await readFile(targetConfig,'utf8'));assert.equal(restored.DEVICE_ID,f.identity.device_id);assert.equal(restored.STORE_ID,f.identity.store_id);
  await application.close();application=undefined;
  application=await launch(targetBase,targetConfig,{...restored,LOCAL_SYNC_ENABLED:'false'},false);page=await application.firstWindow();page.setDefaultTimeout(30000);
  await page.getByLabel('Login',{exact:true}).waitFor();assert.equal(await page.locator('.navigation').count(),0);
  await page.getByLabel('Login',{exact:true}).fill('owner');await page.getByLabel('Senha',{exact:true}).fill('Sync-test-only-password-123!');await page.getByRole('button',{name:'Entrar',exact:true}).click();await page.locator('nav.navigation').waitFor();
  await capture(page,'reentrada-na-loja.png');
  await writeFile(join(output,'native.json'),JSON.stringify({passed:true,scope:'Electron/preload/IPC/local-service/SQLite/DPAPI/API/MySQL in isolated QA profiles',native_export:true,password_mismatch_and_wrong_password_rejected:true,renderer_arbitrary_path_rejected:true,first_use_restore_without_activation:true,cold_start_delay_ms:coldDelay,actual_wait_ms:elapsed,temporary_503_retried:warmingRetry,waiting_after_35s_without_false_error:coldDelay>35000,fresh_login_required:true,same_store_and_terminal_preserved:true,real_windows_user_change_tested:false},null,2));
  console.log('Native portable backup/recovery passed, including delayed server response.');
}catch(error){if(application){const page=application.windows().find(page=>!page.isClosed());if(page)console.log('Native QA visible state:',await page.locator('body').innerText().catch(()=>'(closed)'));}throw error;}finally{await application?.close().catch(()=>{});await api.close();await f.close();}
