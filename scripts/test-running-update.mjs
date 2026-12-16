// Isolated upgrade with an abandoned lock, then an application actively using SQLite.
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join,basename} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {_electron} from 'playwright-core';
import Database from 'better-sqlite3';
import {SqliteStore} from '../dist/packages/infrastructure/sqlite/src/store.js';
import {sqliteBusinessUnitOfWork} from '../dist/packages/infrastructure/sqlite/src/business.js';
import {businessHash} from '../dist/packages/infrastructure/persistence/src/business-repository.js';
import {CashService} from '../dist/packages/application/src/cash-service.js';
import {SalesService} from '../dist/packages/application/src/sales-service.js';
import {permissions} from '../dist/packages/domain/src/authorization.js';
const [mode,installation,installer,log]=process.argv.slice(2);
assert.equal(basename(installation),'Venprox');assert.ok(installation.includes('venprox-inno-qa-'));
const data=join(installation,'qa-data'),database=join(data,'data/terminal.db'),configuration=join(data,'config/local.env');
if(mode==='prepare'){
 await mkdir(join(data,'data'),{recursive:true});await mkdir(join(data,'config'),{recursive:true});
 const identity={store_id:randomUUID(),device_id:randomUUID()},db=SqliteStore.open(database,identity,true);
 try{
 await db.migrate();await db.provisionIdentity();const clock={now:()=>new Date()},context={...identity,user_id:randomUUID(),permissions,permissions_version:1,authorization_id:randomUUID(),authorization_origin:'online',authorized_at:new Date().toISOString(),expires_at:new Date(Date.now()+3600000).toISOString()},deps={storeId:identity.store_id,deviceId:identity.device_id,clock,ids:{generate:randomUUID},hash:businessHash,unitOfWork:sqliteBusinessUnitOfWork(db),local:true,remoteWritesEnabled:false};
 const opened=await new CashService(deps).open(context,randomUUID(),{opening_cents:0,business_date:new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo'}).format(new Date()),time_zone:'America/Sao_Paulo'}),sales=new SalesService(deps,async()=> 'CX99'),id=randomUUID();
 await sales.createDraft(context,randomUUID(),id,{customer_id:null,note:'Isolated updater test',discount_cents:0,items:[{id:randomUUID(),product_id:null,description:'QA manual item',quantity_milli:1000,price_cents:100}]});
 await sales.complete(context,randomUUID(),{sale_id:id,session_id:opened.session.id,expected_draft_version:1,expected_settings_version:1,payments:[{id:randomUUID(),method:'cash',applied_cents:100,tendered_cents:100,change_cents:0}]});
 await writeFile(configuration,Object.entries({STORE_ID:identity.store_id,DEVICE_ID:identity.device_id,LOCAL_DATABASE_PATH:database.replaceAll('\\','/'),LOCAL_SYNC_ENABLED:'false',LOG_LEVEL:'silent'}).map(([key,value])=>key+'='+JSON.stringify(value)).join('\n')+'\n');
 }finally{await db.close();}
 const dead=spawn(process.execPath,['-e','process.exit(0)'],{windowsHide:true,stdio:'ignore'});await once(dead,'exit');await writeFile(database+'.owner.lock',String(dead.pid));
 console.log('Updater fixture prepared: synthetic sale and abandoned marker.');
}else if(mode==='reinstall'){
 const bundle=JSON.parse(await readFile('artifacts/desktop-latest.json','utf8')),packageDirectory=join(installation,bundle.build_id),executable=join(packageDirectory,'runtime/electron/Venprox.exe');
 assert.equal(existsSync(database+'.owner.lock'),false,'first installation archived the abandoned marker');
 assert.ok((await readdir(join(data,'logs'))).some(name=>name.startsWith('stale-owner-lock-')));
 const facts=()=>{const db=new Database(database,{readonly:true,fileMustExist:true});try{const tables=['sales','sale_items','sale_payments','cash_sessions','cash_movements','operation_outbox','device_sequences','instance_identity'];return Object.fromEntries(tables.map(table=>[table,createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all())).digest('hex')]));}finally{db.close();}};
 const before=facts(),originalConfig=await readFile(configuration,'utf8');
 const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>! /^(MYSQL_|AUTH_|LOCAL_|VENPROX_|ELECTRON_|RECOVERY_)/.test(key)));
 let application;
 try{
 application=await _electron.launch({executablePath:executable,args:[],env:{...clean,LOCALAPPDATA:join(data,'qa-user'),VENPROX_LOCAL_ENV:configuration,VENPROX_QA_HIDDEN:'true',VENPROX_UI_DATA_DIRECTORY:join(data,'interface')},timeout:30000});
 const page=await application.firstWindow();await page.locator('body').waitFor();
 await application.evaluate(({BrowserWindow})=>{for(const window of BrowserWindow.getAllWindows())window.showInactive();});
 assert.ok(existsSync(database+'.owner.lock'));const oldService=Number(await readFile(database+'.owner.lock','utf8'));process.kill(oldService,0);
 const stopped=once(application.process(),'exit');
 const setup=spawn(installer,['/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/CURRENTUSER','/VenproxIsolatedQA=1','/TASKS=','/DIR='+installation,'/LOG='+log],{windowsHide:true,stdio:'ignore'});
 assert.equal((await once(setup,'exit'))[0],0,'reinstallation with a running old app');
 assert.equal((await stopped)[0],0,'old app closed normally');application=undefined;
 assert.equal(existsSync(database+'.owner.lock'),false,'service exited and released SQLite');
 assert.deepEqual(facts(),before);assert.equal(await readFile(configuration,'utf8'),originalConfig);
 const check=new Database(database,{readonly:true,fileMustExist:true});try{assert.equal(check.pragma('integrity_check',{simple:true}),'ok');assert.equal(check.prepare('SELECT COUNT(*) n FROM sales').get().n,1);}finally{check.close();}
 await writeFile('artifacts/running-update-proof.json',JSON.stringify({build_id:bundle.build_id,stale_owner_archived_on_first_install:true,old_app_running_during_reinstall:true,old_app_closed_normally:true,local_service_exited:true,database_owner_lock_released:true,financial_facts_and_operation_ids_preserved:true,configuration_preserved:true,integrity:'ok',synthetic_sales:1},null,2));
 console.log('Running upgrade passed: old app/service closed, stale marker archived, sale and operation IDs preserved.');
 }finally{await application?.close().catch(()=>{});}
}else throw Error('Invalid updater test mode');
