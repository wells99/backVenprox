import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron } from 'playwright-core';
import electron from 'electron';
import Database from 'better-sqlite3';
import { SqliteStore } from '../dist/packages/infrastructure/sqlite/src/store.js';
import { sqliteBusinessUnitOfWork } from '../dist/packages/infrastructure/sqlite/src/business.js';
import { sqliteAuthCache } from '../dist/packages/infrastructure/sqlite/src/auth-cache.js';
import { windowsSecretProtector } from '../dist/packages/infrastructure/native/src/dpapi.js';
import { businessHash } from '../dist/packages/infrastructure/persistence/src/business-repository.js';
import { CashService } from '../dist/packages/application/src/cash-service.js';
import { ReminderService } from '../dist/packages/application/src/reminder-service.js';
import { permissions } from '../dist/packages/domain/src/authorization.js';
import { syncHashValue } from '../dist/packages/infrastructure/security/src/sync-validation.js';
import { generateAuthKeys, createAuthCrypto } from '../dist/packages/infrastructure/security/src/crypto.js';
import { createGetCompatibility } from '../dist/packages/application/src/get-compatibility.js';
import { createCompatibilityPolicy } from '../dist/packages/domain/src/compatibility.js';

const base=await mkdtemp(join(tmpdir(),'venprox-offline-experience-')),identity={store_id:randomUUID(),device_id:randomUUID()},userId=randomUUID();
const dbPath=join(base,'terminal.db'),keys=generateAuthKeys(),crypto=createAuthCrypto(keys.privateKey,keys.fingerprintKey);
const product={id:randomUUID(),store_id:identity.store_id,name:'Café teste offline',search_key:'cafe teste offline',internal_code:'QA-COFFEE',code_key:'QA-COFFEE',unit:'unit',price_cents:100,cost_cents:5,category_id:null,active:true,version:1,barcodes:[]};
let apiAvailable=true,syncAvailable=false,frontier='0',offlineGrantCalls=0,application,page,origin,seed;
const receipts=new Map(),storeSettings={id:identity.store_id,store_id:identity.store_id,version:1,stock_policy:'permissive',strict_scope:'local_terminal',images_enabled:0};
const records=[{table:'products',value:product},{table:'store_settings',value:storeSettings},{table:'stock_balances',value:{store_id:identity.store_id,product_id:product.id,quantity_milli:10000,version:1}}];
const snapshotPage={page:0,records,checksum:syncHashValue(records)},snapshotId=randomUUID();
const manifest={id:snapshotId,...identity,kind:'initial',state:'ready',cut_cursor:'0',created_at:new Date().toISOString(),expires_at:new Date(Date.now()+3600000).toISOString(),schema_version:17,protocol_version:1,event_version:2,device_received_seq:'0',modules:{catalog:1,identity_references:1,stock:1,credit:0,reminders:1},counts:{products:1,store_settings:1,stock_balances:1},pages:[{page:0,records:3,checksum:snapshotPage.checksum}],checksum:syncHashValue([snapshotPage.checksum]),bytes:Buffer.byteLength(JSON.stringify([snapshotPage])),capture_ms:1};
const server=createServer(async(request,response)=>{
  try {
    const path=new URL(request.url,'http://localhost').pathname;
    if(path==='/api/v1/auth/offline-grant')offlineGrantCalls++;
    if(!apiAvailable||(!syncAvailable&&!path.startsWith('/api/v1/auth/'))){response.writeHead(503,{'content-type':'application/json'});response.end(JSON.stringify({error:{code:'API_UNAVAILABLE',message:'Teste de indisponibilidade.',request_id:randomUUID(),field_errors:[],retryable:true}}));return;}
    let raw='';for await(const chunk of request)raw+=chunk;const body=raw?JSON.parse(raw):{};
    const wrap=data=>{response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({data,meta:{request_id:randomUUID()}}));};
    if(path==='/api/v1/auth/login'){
      const now=Date.now(),context={...identity,user_id:userId,permissions,permissions_version:1,authorization_id:randomUUID(),authorization_origin:'online',authorized_at:new Date(now).toISOString(),expires_at:new Date(now+(body.session_hours??1)*3600000).toISOString()};
      response.setHeader('set-cookie',['venprox_access='+crypto.token()+'; Path=/; HttpOnly','venprox_refresh='+crypto.token()+'; Path=/; HttpOnly']);
      wrap({user:{id:userId,login:'qa',name:'Operador de teste',role:'admin',active:true,permissions_version:1,version:1},context,csrf_token:crypto.token()});
    } else if(path==='/api/v1/auth/offline-grant'){response.writeHead(409,{'content-type':'application/json'});response.end(JSON.stringify({error:{code:'OFFLINE_DISABLED',retryable:false}}));}
    else if(path==='/api/v1/auth/logout')wrap({ok:true});
    else if(path==='/api/v1/compatibility')wrap(createGetCompatibility(createCompatibilityPolicy('0.1.0',[1]),'0.1.0')());
    else if(path==='/api/v1/sync/device-state')wrap({...identity,received_seq:frontier,accepted_protocols:[1],sync_enabled:true,local_pending:'unknown'});
    else if(path==='/api/v1/sync/snapshots')wrap(manifest);
    else if(path.endsWith('/pages/0'))wrap(snapshotPage);
    else if(path==='/api/v1/sync/changes')wrap({items:[],next_cursor:'0',retention_floor:'0',has_more:false,protocol_version:1,event_version:2});
    else if(path==='/api/v1/sync/push'){
      const items=body.items.map(event=>{if(receipts.has(event.operation_id))return {...receipts.get(event.operation_id),status:'duplicate',code:'DUPLICATE'};
        const receipt={operation_id:event.operation_id,device_id:event.device_id,device_seq:event.device_seq,payload_hash:event.payload_hash,status:'applied',code:'APPLIED',result:{entity_id:event.payload.sale?.id??event.payload.rule?.id??null,received_at:new Date().toISOString(),reconciliation:'not_applicable'}};
        receipts.set(event.operation_id,receipt);frontier=event.device_seq;return receipt;});wrap({items});
    } else if(path==='/api/v1/sync/status')wrap({accepted:true});
    else {response.writeHead(404);response.end();}
  } catch {response.writeHead(500);response.end();}
});
const until=async(condition,label)=>{const end=Date.now()+25000;while(!await condition()){if(Date.now()>end)throw new Error(label);await new Promise(done=>setTimeout(done,150));}};
const inspect=sql=>{const db=new Database(dbPath,{readonly:true,fileMustExist:true});try{return db.prepare(sql).get();}finally{db.close();}};
const capture=async(name)=>{const handle=await application.browserWindow(page);const png=await handle.evaluate(async win=>(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString('base64'));await writeFile(resolve('artifacts',name),Buffer.from(png,'base64'));};
try {
  await new Promise(done=>server.listen(0,'127.0.0.1',done));origin='http://127.0.0.1:'+server.address().port;
  seed=SqliteStore.open(dbPath,identity,true);await seed.migrate();await seed.provisionIdentity();
  const uow=sqliteBusinessUnitOfWork(seed),clock={now:()=>new Date()},context={...identity,user_id:userId,permissions,permissions_version:1,authorization_origin:'online',authorization_id:randomUUID(),authorized_at:new Date(Date.now()-1000).toISOString(),expires_at:new Date(Date.now()+86400000).toISOString()};
  const deps={unitOfWork:uow,storeId:identity.store_id,deviceId:identity.device_id,local:true,remoteWritesEnabled:false,clock,ids:{generate:randomUUID},hash:businessHash};
  await uow.run(async tx=>{await tx.business.saveProduct(product);await tx.business.saveBalance({store_id:identity.store_id,product_id:product.id,quantity_milli:10000,version:1});});
  await new CashService(deps).open(context,randomUUID(),{opening_cents:0,business_date:new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),time_zone:'America/Sao_Paulo'});
  await new ReminderService(deps).save(context,randomUUID(),{mode:'create',scope:'future',rule_id:randomUUID(),description:'Conta vencida de teste',amount_cents:1234,due_at:'2026-01-01T10:00',frequency:'once',interval:1,at:'2026-01-01T10:00'});
  await sqliteAuthCache(seed,windowsSecretProtector(`venprox-auth-v1:${identity.store_id}:${identity.device_id}`)).saveDevice({...identity,code:'CX99',device_credential:crypto.token(),grant_public_key:crypto.publicKey(),offline_enabled:false});
  await seed.close();seed=undefined;
  const config=join(base,'local.env');await writeFile(config,Object.entries({...identity,STORE_ID:identity.store_id,DEVICE_ID:identity.device_id,LOCAL_DATABASE_PATH:dbPath,AUTH_API_ORIGIN:origin,LOCAL_SYNC_ENABLED:'true',LOCAL_SYNC_POLL_MS:'1000',NODE_ENV:'test',LOG_LEVEL:'silent'}).filter(([key])=>key!=='store_id'&&key!=='device_id').map(([key,value])=>key+'='+JSON.stringify(value.replaceAll('\\','/'))).join('\n')+'\n');
  const bundle=process.env.VENPROX_PACKAGE_DIRECTORY;
  const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>! /^(MYSQL_|AUTH_|LOCAL_|VENPROX_|ELECTRON_)/.test(key)));
  application=await _electron.launch({executablePath:bundle?join(bundle,'runtime/electron/Venprox.exe'):electron,args:bundle?[]:[resolve('dist/apps/native/src/main.js')],env:{...clean,LOCALAPPDATA:base,...Object.fromEntries(Object.entries((await import('node:util')).parseEnv(await readFile(config,'utf8')))),VENPROX_LOCAL_ENV:config,VENPROX_NODE_PATH:process.execPath,VENPROX_QA_HIDDEN:'true',VENPROX_UI_DATA_DIRECTORY:join(base,'interface')},timeout:25000});
  page=await application.firstWindow();page.setDefaultTimeout(15000);
  await application.evaluate(({BrowserWindow})=>{for(const win of BrowserWindow.getAllWindows())win.showInactive();});
  const login=async()=>{await page.getByLabel('Login',{exact:true}).fill('qa');await page.getByLabel('Senha',{exact:true}).fill('QA-lab-password-only!');await page.getByRole('button',{name:'Entrar',exact:true}).click();await page.getByRole('navigation',{name:'Menu principal'}).waitFor();};
  await login();await page.locator('.reminder-toast').waitFor();
  assert.ok(Math.abs((await page.locator('.sidebar').boundingBox()).width-228.8)<1);
  await capture('experience-sales-toast.png');
  await page.getByRole('link',{name:'Configurações',exact:true}).click();await page.locator('.reminder-toast').waitFor();
  await page.getByRole('button',{name:'Terminal',exact:true}).click();
  await page.getByLabel('Duração do login',{exact:true}).selectOption('24');await page.getByRole('button',{name:'Salvar duração',exact:true}).click();
  await until(()=>inspect('SELECT session_hours FROM terminal_settings').session_hours===24,'Duração não persistiu');
  await page.getByLabel('Duração do login',{exact:true}).waitFor();
  await capture('experience-session-settings.png');
  await page.getByRole('link',{name:'Vendas',exact:true}).click();apiAvailable=false;
  await page.getByRole('link',{name:'Nova venda',exact:true}).click();await page.getByLabel('Buscar produto',{exact:true}).waitFor();
  assert.equal(await page.locator('.sidebar').count(),0);await page.locator('.reminder-toast').waitFor();
  await capture('experience-dedicated-sale.png');
  await page.getByLabel('Buscar produto',{exact:true}).fill('Café');
  await page.getByRole('button',{name:/Café teste offline/}).dblclick();await page.getByRole('cell',{name:'Café teste offline',exact:true}).waitFor();
  await page.getByLabel('Buscar produto',{exact:true}).press('F2');await page.getByLabel('Valor em Dinheiro',{exact:true}).waitFor();
  await page.getByLabel('Valor em Dinheiro',{exact:true}).press('F2');await page.getByRole('heading',{name:'Venda feita com sucesso!!',exact:true}).waitFor();
  assert.equal(inspect('SELECT COUNT(*) AS n FROM sales').n,1);
  assert.ok(inspect("SELECT COUNT(*) AS n FROM operation_outbox WHERE state='pending'").n>0);
  assert.equal(await page.locator('.sidebar').count(),0);
  await page.getByRole('button',{name:'Voltar ao histórico',exact:true}).click();await page.locator('.sidebar').waitFor();
  assert.equal(await page.locator('.real-error').count(),0);
  await page.getByRole('button',{name:'Sair',exact:true}).click();await page.getByLabel('Login',{exact:true}).waitFor();
  await page.getByLabel('Login',{exact:true}).fill('qa');await page.getByLabel('Senha',{exact:true}).fill('QA-lab-password-only!');await page.getByRole('button',{name:'Entrar',exact:true}).click();
  await page.getByText('Este terminal ainda não recebeu uma autorização offline. Conecte-se e entre online para prepará-lo.',{exact:true}).waitFor();assert.equal(await page.locator('.sidebar').count(),0);
  apiAvailable=true;syncAvailable=true;await login();
  const auth=await page.evaluate(()=>window.venprox['auth.getContext']({}));
  assert.equal(Date.parse(auth.data.context.expires_at)-Date.parse(auth.data.context.authorized_at),86400000);
  await until(()=>inspect("SELECT COUNT(*) AS n FROM operation_outbox WHERE state='pending'").n===0,'Retentativa automática não confirmou a fila');
  assert.equal(inspect('SELECT COUNT(*) AS n FROM sales').n,1);assert.equal(offlineGrantCalls,2);
  await page.getByRole('link',{name:'Produtos',exact:true}).click();assert.equal(await page.locator('.reminder-toast').count(),0);
  await writeFile('artifacts/offline-experience-proof.json',JSON.stringify({tested_at:new Date().toISOString(),packaged:Boolean(bundle),package_directory:bundle??null,global_toast_before_bills_route:true,toast_survives_navigation_and_checkout:true,sidebar_width:228.8,dedicated_checkout:true,history_restores_sidebar:true,session_hours_persisted:24,new_online_session_hours:24,offline_login_blocked:true,offline_grant_requests:offlineGrantCalls,sale_committed_offline:true,automatic_retry_confirmed:true,sales_after_retry:1,server_receipts:receipts.size},null,2));
  console.log('Experiência aprovada: toast global, barra 30%, checkout dedicado, sessão 24h, venda offline e reenvio sem duplicar.');
} catch(error) {if(page&&!page.isClosed()){
  console.error('UI_FAILURE_DETAILS',await page.evaluate(async()=>{const result=[];for(const key of Object.keys(localStorage).filter(key=>key.endsWith(':intents'))){for(const item of JSON.parse(localStorage.getItem(key)??'[]')){const response=await window.venprox[item.type](item.body);result.push({type:item.type,error:response.error?.code??null});}}return result;}).catch(()=>[]));
  console.error((await page.locator('body').innerText()).slice(0,4500));await capture('experience-failure.png').catch(()=>{});}throw error;}
finally {await application?.close().catch(()=>{});await seed?.close();await new Promise(done=>server.close(done));await rm(base,{recursive:true,force:true});}
