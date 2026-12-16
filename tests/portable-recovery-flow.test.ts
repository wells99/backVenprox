import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {parseEnv} from 'node:util';
import {createConnection} from 'mysql2/promise';
import {syncFixture} from './sync-fixture.js';
import {fails} from './financial-fixture.js';
import {buildApi} from '../apps/api/src/app.js';
import {createLogger} from '../packages/infrastructure/runtime/src/logger.js';
import {SyncService} from '../packages/application/src/sync-service.js';
import {DownloadService} from '../packages/application/src/download-service.js';
import {CashService} from '../packages/application/src/cash-service.js';
import {SalesService} from '../packages/application/src/sales-service.js';
import {LocalSyncService} from '../packages/application/src/local-sync-service.js';
import {mysqlSyncUnitOfWork,atomicSyncPublication} from '../packages/infrastructure/mysql/src/sync.js';
import {sqliteLocalSyncUnitOfWork} from '../packages/infrastructure/sqlite/src/local-sync.js';
import {SqliteStore} from '../packages/infrastructure/sqlite/src/store.js';
import {sqliteAuthCache} from '../packages/infrastructure/sqlite/src/auth-cache.js';
import {exportPortableBackup} from '../packages/infrastructure/sqlite/src/portable-recovery.js';
import {PortableRecoveryCoordinator} from '../packages/infrastructure/sqlite/src/portable-coordinator.js';
import {syncHashValue,syncEnvelopeHash} from '../packages/infrastructure/security/src/sync-validation.js';
import {syncGateway} from '../packages/infrastructure/security/src/sync-gateway.js';
import type {SyncEnvelope} from '../packages/application/src/sync-ports.js';

const password='Only-recovery-test-234!';
const protect=(name:string)=>({protect:async(s:string)=>name+':'+Buffer.from(s).toString('base64'),unprotect:async(s:string)=>{if(!s.startsWith(name+':'))throw Error('WRONG_PROFILE');return Buffer.from(s.slice(name.length+1),'base64').toString();}});
const events=(store:SqliteStore)=>{
  const rows=store.database.prepare('SELECT * FROM operation_outbox ORDER BY device_seq').all() as {operation_id:string;device_seq:number;event_type:string;occurred_at:string;payload:string;authorization_context:string}[];
  return rows.map(row=>{const e:SyncEnvelope={protocol_version:1,payload_version:1,store_id:store.identity.store_id,device_id:store.identity.device_id!,operation_id:row.operation_id,device_seq:String(row.device_seq),type:row.event_type,occurred_at_device:row.occurred_at,origin_authorization:{context:JSON.parse(row.authorization_context),signature:null},dependencies:[],payload:JSON.parse(row.payload),payload_hash:''};e.payload_hash=syncEnvelopeHash(e);return e;});
};
const localDelivery=(store:SqliteStore)=>new LocalSyncService({unitOfWork:sqliteLocalSyncUnitOfWork(store),storeId:store.identity.store_id,deviceId:store.identity.device_id!,clock:{now:()=>new Date()},ids:{generate:randomUUID},hashEnvelope:syncEnvelopeHash,validateEnvelope:()=>true,validateReceipt:()=>true,random:()=>.5});

for(const scenario of ['pending-corrupt-source','server-ahead-interrupted','config-publication-interrupted'] as const)test('recuperação portátil HTTP/MySQL/SQLite: '+scenario,{skip:!process.env.MYSQL_PASSWORD,timeout:90000},async()=>{
  const f=await syncFixture('b18');
  const remote=new SyncService({...f.deps,clock:f.businessDeps.clock,publication:atomicSyncPublication});
  const download=new DownloadService({unitOfWork:mysqlSyncUnitOfWork(f.store),storeId:f.identity.store_id,clock:f.businessDeps.clock,ids:f.businessDeps.ids,hash:syncHashValue,digest:f.crypto.digest,bytes:value=>Buffer.byteLength(JSON.stringify(value))});
  const http={service:f.auth,origin:'http://127.0.0.1',secureCookies:false,sync:remote,download};
  const app=buildApi({environment:'production',logger:createLogger('portable-recovery-test','silent'),ids:f.deps.ids,auth:http,getCompatibility:()=>({backend_version:'0.1.0',minimum_app_version:'0.1.0',supported_protocol_versions:[1]})});
  try{
    await app.listen({host:'127.0.0.1',port:0});const address=app.server.address();assert.ok(address&&typeof address!=='string');http.origin='http://127.0.0.1:'+address.port;
    const old=protect('old-windows'),target=protect('new-windows');
    f.local.database.prepare('INSERT INTO auth_local_device VALUES(1,?,?,?)').run(f.identity.store_id,f.identity.device_id,await old.protect(JSON.stringify({store_id:f.identity.store_id,device_id:f.identity.device_id,code:f.device.code,device_credential:f.device.credential,grant_public_key:f.crypto.publicKey()})));
    await localDelivery(f.local).initialize();
    const originals=events(f.local),first=await remote.push(f.device.credential,scenario==='pending-corrupt-source'?originals.slice(0,3):originals);
    assert.ok(first.items.every(r=>r.status==='applied'),JSON.stringify(first.items));
    let offlineAuthorization:string|undefined;
    if(scenario==='pending-corrupt-source'){
      const connection=await createConnection(f.options);try{await connection.query('UPDATE auth_installation SET offline_ttl_seconds=86400 WHERE store_id=?',[f.identity.store_id]);}finally{await connection.end();}
      offlineAuthorization=(await f.auth.offlineGrant(f.login.access,f.device.credential)).authorization;
      const context=f.crypto.verifyGrant(offlineAuthorization,f.crypto.publicKey());
      f.local.database.prepare('INSERT INTO sync_origin_proofs VALUES(?,?)').run(context.authorization_id,await old.protect(offlineAuthorization));
      f.businessDeps.clock.now=()=>new Date('2026-11-25T12:01:00.000Z');
      const cash=new CashService(f.localDeps),sales=new SalesService(f.localDeps,async()=>f.device.code);
      const opened=(await cash.open(context,randomUUID(),{opening_cents:100,business_date:'2026-11-25',time_zone:'America/Sao_Paulo'})).session;
      const saleId=randomUUID();await sales.createDraft(context,randomUUID(),saleId,{items:[{id:randomUUID(),product_id:null,description:'Venda offline a recuperar',quantity_milli:1000,price_cents:345}],customer_id:null,note:null,discount_cents:0});
      await sales.complete(context,randomUUID(),{sale_id:saleId,session_id:opened.id,expected_draft_version:1,expected_settings_version:2,payments:[{id:randomUUID(),method:'cash',applied_cents:345,tendered_cents:345,change_cents:0}]});
    }
    const file=join(f.directory,'portable.venproxbackup');
    await exportPortableBackup({store:f.local,file,password,origin:http.origin,protector:old});
    if(scenario==='server-ahead-interrupted'){
      const opened=(await new CashService(f.localDeps).open(f.context,randomUUID(),{opening_cents:777,business_date:'2026-11-25',time_zone:'America/Sao_Paulo'})).session;
      await new CashService(f.localDeps).register(f.context,randomUUID(),'supply',{session_id:opened.id,amount_cents:99,reason:'Depois da cópia'});
      const extra=events(f.local).slice(originals.length),sent=await remote.push(f.device.credential,extra);assert.ok(sent.items.every(r=>r.status==='applied'),JSON.stringify(sent));
    }
    const expected={sales:Number((f.local.database.prepare('SELECT COUNT(*) n FROM sales').get() as {n:number}).n),cash:String((f.local.database.prepare('SELECT SUM(amount_cents) n FROM cash_movements').get() as {n:number}).n),sequence:String((f.local.database.prepare('SELECT sequence_value n FROM device_sequences').get() as {n:number}).n)};
    f.businessDeps.clock.now=()=>new Date('2026-11-25T12:10:00.000Z');
    const base=join(f.directory,'replacement'),config=join(base,'config','local.env');await mkdir(join(base,'config'),{recursive:true});
    let bad:Buffer|undefined;
    if(scenario==='pending-corrupt-source'){
      const damaged=join(base,'old.db');await f.local.backup(damaged);bad=Buffer.alloc(1024,0x51);await writeFile(damaged,bad);
      await writeFile(config,`STORE_ID=${f.identity.store_id}\nDEVICE_ID=${f.identity.device_id}\nAUTH_API_ORIGIN=${http.origin}\nLOCAL_DATABASE_PATH=${damaged.replaceAll('\\','/')}\n`);
    }
    let stopped=false,interrupt=scenario!=='pending-corrupt-source';
    const interruptPoint=scenario==='server-ahead-interrupted'?'after-claim':'after-config';
    const options={base,config,protector:()=>target,stop:async()=>{stopped=true;},checkpoint:async(point:string)=>{if(interrupt&&point===interruptPoint){interrupt=false;throw Error('SIMULATED_PROCESS_EXIT_AFTER_TRANSFER');}}};
    let coordinator=new PortableRecoveryCoordinator(options);
    const staged=await coordinator.inspect(file,password);
    if(scenario!=='pending-corrupt-source'){
      await assert.rejects(coordinator.activate(staged.stage_id,'owner','Sync-test-only-password-123!'),/SIMULATED_PROCESS_EXIT/);
      coordinator=new PortableRecoveryCoordinator({...options,checkpoint:async()=>{}});assert.equal((await coordinator.resume())?.status,scenario==='server-ahead-interrupted'?'claiming':'activating');
    }
    const activated=await coordinator.activate(staged.stage_id,'owner','Sync-test-only-password-123!');
    assert.equal(activated.status,'activated');assert.equal(stopped,true);
    if(scenario==='server-ahead-interrupted')assert.equal(activated.result?.recovered_server_operations,2);
    const restoredConfig=parseEnv(await readFile(config,'utf8')),restored=SqliteStore.open(restoredConfig.LOCAL_DATABASE_PATH!,f.identity);
    try{
      assert.equal(restored.database.pragma('integrity_check',{simple:true}),'ok');assert.deepEqual(restored.database.pragma('foreign_key_check'),[]);
      assert.equal((restored.database.prepare('SELECT COUNT(*) n FROM sales').get() as {n:number}).n,expected.sales);
      assert.equal(String((restored.database.prepare('SELECT SUM(amount_cents) n FROM cash_movements').get() as {n:number}).n),expected.cash);
      assert.equal(String((restored.database.prepare('SELECT sequence_value n FROM device_sequences').get() as {n:number}).n),expected.sequence);
      const cache=sqliteAuthCache(restored,target),paired=await cache.device();assert.ok(paired);assert.equal(paired.session,undefined);
      await assert.rejects(remote.deviceState(f.device.credential),fails('DEVICE_AUTHENTICATION_REQUIRED'));
      const delivery=localDelivery(restored);await delivery.initialize();const gateway=syncGateway(http.origin,undefined,f.identity.store_id);
      for(let count=0;count<100;count++){
        const source=await delivery.deps.unitOfWork.run(tx=>tx.sync.sourceNext());if(!source)break;
        const context=JSON.parse(source.authorization_context!) as {authorization_origin:string;authorization_id:string};
        const proof=context.authorization_origin==='offline'?await cache.proof!(context.authorization_id):undefined;
        const next=await delivery.prepareNext(proof??null);assert.ok(next);
        const sending=await delivery.markSending(next.operation_id),receipt=await gateway.push(paired,sending);
        assert.ok(['applied','duplicate'].includes(receipt.status),JSON.stringify(receipt));await delivery.acceptReceipt(next.operation_id,receipt);
      }
      assert.equal((await delivery.deps.unitOfWork.run(tx=>tx.sync.status())).pending,0);
      assert.equal(await f.count('sales'),expected.sales);
      const before=await f.count('cash_movements');assert.equal(await delivery.prepareNext(null),undefined);assert.equal(await f.count('cash_movements'),before);
      if(offlineAuthorization)assert.equal((await cache.proof!(f.crypto.verifyGrant(offlineAuthorization,f.crypto.publicKey()).authorization_id)),offlineAuthorization);
    }finally{await restored.close();}
    if(bad){assert.deepEqual(await readFile(join(base,'old.db')),bad);const state=await coordinator.pending();assert.ok(state);assert.deepEqual(await readFile(join(state.directory,'previous-installation','source.db')),bad);}
    assert.equal((await coordinator.activate(staged.stage_id,'owner','ignored')).status,'activated');
  }finally{await app.close();await f.close();}
});
