import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { join,resolve } from 'node:path';
import { mkdir,writeFile } from 'node:fs/promises';
import { _electron,type ElectronApplication,type Page } from 'playwright-core';
import electron from 'electron';
import Database from 'better-sqlite3';
import { financialFixture } from './financial-fixture.js';
import { AuthService } from '../packages/application/src/auth-service.js';
import { CatalogService } from '../packages/application/src/catalog-service.js';
import { SyncService } from '../packages/application/src/sync-service.js';
import { DownloadService } from '../packages/application/src/download-service.js';
import { authUnitOfWork } from '../packages/infrastructure/mysql/src/auth-repository.js';
import { provisionAuth } from '../packages/infrastructure/mysql/src/auth-provision.js';
import { mysqlSyncUnitOfWork,atomicSyncPublication } from '../packages/infrastructure/mysql/src/sync.js';
import { createAuthCrypto,generateAuthKeys } from '../packages/infrastructure/security/src/crypto.js';
import { syncEnvelopeHash,syncHashValue,validateSyncPayload } from '../packages/infrastructure/security/src/sync-validation.js';
import { SqliteStore } from '../packages/infrastructure/sqlite/src/store.js';
import { MysqlStore } from '../packages/infrastructure/mysql/src/store.js';
import { buildApi } from '../apps/api/src/app.js';
import { createLogger } from '../packages/infrastructure/runtime/src/logger.js';

test('Electron e MySQL reais: fiado e venda sem rede são recebidos; Atualizar confere o envio',{skip:!process.env.MYSQL_PASSWORD,timeout:180000},async()=>{
  const f=await financialFixture('mysql','b14_ui_fix');assert.ok(f.store instanceof MysqlStore);
  const clock={now:()=>new Date()},keys=generateAuthKeys(),crypto=createAuthCrypto(keys.privateKey,keys.fingerprintKey),password='Sales-sync-UI-test-only-2026!',token=crypto.token(),unitOfWork=mysqlSyncUnitOfWork(f.store);
  const authService=new AuthService({unitOfWork:authUnitOfWork(f.store),storeId:f.identity.store_id,clock,ids:f.deps.ids,crypto});
  const sync=new SyncService({unitOfWork,storeId:f.identity.store_id,clock,ids:f.deps.ids,digest:crypto.digest,hashEnvelope:syncEnvelopeHash,hashValue:syncHashValue,validatePayload:validateSyncPayload,verifyOriginSignature:s=>crypto.verifyGrant(s,crypto.publicKey()),publication:atomicSyncPublication,writesEnabled:true});
  const download=new DownloadService({unitOfWork,storeId:f.identity.store_id,clock,ids:f.deps.ids,digest:crypto.digest,hash:syncHashValue,bytes:v=>Buffer.byteLength(JSON.stringify(v))});
  const options={service:authService,origin:'http://127.0.0.1',secureCookies:false,sync,download};
  const make=()=>buildApi({environment:'production',logger:createLogger('sync-ui','silent'),ids:f.deps.ids,auth:options,getCompatibility:()=>({backend_version:'0.1.0',minimum_app_version:'0.1.0',supported_protocol_versions:[1]})});
  let api=make(),native:ElectronApplication|undefined,page:Page|undefined,origin='';
  const output=resolve('artifacts/sales-sync-2026-11-30',process.env.VENPROX_PACKAGE_DIRECTORY?'installed':'source'),path=join(f.directory,'sales-sync.db'),config=join(f.directory,'local.env');
  const local=()=>{const db=new Database(path,{readonly:true,fileMustExist:true});return {db,close:()=>db.close()};};
  const capture=async(name:string)=>{const win=await native!.browserWindow(page!);const data=await win.evaluate(async w=>(await w.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString('base64'));await writeFile(join(output,name),Buffer.from(data,'base64'));};
  try{
    await mkdir(output,{recursive:true});
    await provisionAuth(f.options,f.identity.store_id,crypto.digest(token),new Date(Date.now()+3600000).toISOString(),604800);
    await authService.activate({installation_token:token,store_name:'Teste de sincronização',login:'owner',name:'Administrador QA',password},'test');
    const logged=await authService.login('owner',password,'test'),invite=await authService.invitation(logged.access),catalog=new CatalogService({...f.deps,clock,local:false,remoteWritesEnabled:true});
    await catalog.createProduct(logged.context,randomUUID(),{name:'Café sync real',internal_code:'SYNC-UI',price_cents:100,unit:'unit'});
    await catalog.createCustomer(logged.context,randomUUID(),{name:'Cliente sync real'});
    const seed=SqliteStore.open(path,f.identity,true);try{await seed.migrate();await seed.provisionIdentity();}finally{await seed.close();}
    origin=await api.listen({host:'127.0.0.1',port:0});options.origin=origin;
    const configured={NODE_ENV:'test',LOG_LEVEL:'silent',LOCAL_DATABASE_PATH:path,STORE_ID:f.identity.store_id,DEVICE_ID:f.identity.device_id,AUTH_API_ORIGIN:origin,LOCAL_SYNC_ENABLED:'true',LOCAL_SYNC_POLL_MS:'1000'};
    await writeFile(config,Object.entries(configured).map(([k,v])=>k+'='+JSON.stringify(v.replaceAll('\\','/'))).join('\n')+'\n');
    const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>! /^(MYSQL_|AUTH_|LOCAL_|VENPROX_|ELECTRON_)/.test(key)));
    const bundle=process.env.VENPROX_PACKAGE_DIRECTORY;
    native=await _electron.launch({executablePath:bundle?join(bundle,'runtime/electron/Venprox.exe'):electron as unknown as string,args:bundle?[]:[resolve('dist/apps/native/src/main.js')],env:{...clean,...configured,LOCALAPPDATA:f.directory,VENPROX_LOCAL_ENV:config,VENPROX_NODE_PATH:process.execPath,VENPROX_UI_DATA_DIRECTORY:join(f.directory,'interface'),VENPROX_QA_HIDDEN:'true'},timeout:25000});
    page=await native.firstWindow();page.setDefaultTimeout(20000);
    await page.getByText('Esta loja já tem outro PDV? Parear com convite',{exact:true}).click();
    await page.getByLabel('Convite de pareamento emitido pelo administrador',{exact:true}).fill(invite.invitation_token);await page.getByRole('button',{name:'Parear terminal',exact:true}).click();
    await page.getByLabel('Login',{exact:true}).fill('owner');await page.getByLabel('Senha',{exact:true}).fill(password);await page.getByRole('button',{name:'Entrar',exact:true}).click();await page.getByRole('navigation',{name:'Menu principal'}).waitFor();
    await page.waitForFunction(async()=>{const bridge=(window as unknown as {venprox:Record<string,(v:unknown)=>Promise<unknown>>}).venprox;const r=await bridge['sync.getStatus']!({});const status=r as {data?:{phase:string}};return status.data?.phase==='idle';});
    await api.close();
    await page.getByRole('link',{name:'Clientes',exact:true}).click();await page.getByRole('button',{name:'Fiado',exact:true}).click();
    await page.getByRole('button',{name:'Aumentar dívida',exact:true}).click();await page.getByLabel('Valor (R$) · obrigatório',{exact:true}).fill('5,00');await page.getByLabel('Motivo · obrigatório',{exact:true}).fill('Fiado antes da venda QA');await page.getByRole('button',{name:'Salvar lançamento',exact:true}).click();await page.getByRole('dialog').waitFor({state:'hidden'});
    await page.getByRole('link',{name:'Vendas',exact:true}).click();await page.getByRole('link',{name:'Nova venda',exact:true}).click();
    await page.getByLabel('Dinheiro inicial (R$)',{exact:true}).fill('0,00');await page.getByRole('button',{name:'Confirmar',exact:true}).click();
    const search=page.getByLabel('Buscar produto',{exact:true});await search.waitFor();await search.fill('Café sync real');await page.getByRole('button',{name:/Café sync real/}).dblclick();
    await page.getByRole('button',{name:/Conferir pagamento/}).click();await page.getByRole('dialog',{name:'Conferência de pagamento',exact:true}).waitFor();
    await page.getByRole('button',{name:/Concluir venda/}).click();await page.getByRole('button',{name:'Voltar ao histórico',exact:true}).click();
    const selected=local();let sale:{id:string;number:string};try{sale=selected.db.prepare('SELECT id,number FROM sales').get() as {id:string;number:string};assert.equal((selected.db.prepare("SELECT COUNT(*) AS n FROM operation_outbox WHERE state='pending'").get() as {n:number}).n,3);}finally{selected.close();}
    await page.getByRole('row').filter({hasText:sale.number}).getByText('Pendente',{exact:true}).waitFor();await capture('sale-pending-before-connection.png');
    api=make();await api.listen({host:'127.0.0.1',port:Number(new URL(origin).port)});
    await page.getByRole('button',{name:'Atualizar',exact:true}).click();await page.getByText('Envio conferido. Histórico atualizado.',{exact:false}).waitFor({timeout:45000});
    await page.getByRole('row').filter({hasText:sale.number}).getByText('Recebida',{exact:true}).waitFor();
    assert.equal(await f.count('sales'),1);assert.equal(await f.count('credit_entries'),1);
    const pending=local();try{assert.equal((pending.db.prepare("SELECT COUNT(*) AS n FROM operation_outbox WHERE state='pending'").get() as {n:number}).n,0);}finally{pending.close();}
    const received=(await f.rows('sales'))[0]!;assert.equal(received.id,sale.id);
    await page.getByRole('button',{name:'Atualizar',exact:true}).click();await page.getByRole('button',{name:'Atualizar',exact:true}).waitFor();assert.equal(await f.count('sales'),1);
    await capture('sale-received-after-sync.png');
    await writeFile(join(output,'sync-proof.json'),JSON.stringify({tested_at:new Date().toISOString(),packaged:Boolean(bundle),package_directory:bundle??null,sale_id:sale.id,sale_number:sale.number,sale_created_through_electron:true,real_http_mysql_receiver:true,credit_before_sale:true,offline_commit:true,manual_refresh_requests_sync:true,received_in_history:true,source_queue_empty:true,remote_sales:1,remote_credit_entries:1,repeated_refresh_without_duplicates:true},null,2));
  }catch(error){if(page&&!page.isClosed()){await capture('failure.png').catch(()=>{});console.error((await page.locator('body').innerText()).slice(0,3500));}throw error;}
  finally{await native?.close().catch(()=>{});await api.close();await f.close();}
});
