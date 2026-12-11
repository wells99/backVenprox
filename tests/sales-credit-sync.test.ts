import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { syncFixture } from './sync-fixture.js';
import { CatalogService } from '../packages/application/src/catalog-service.js';
import { CreditService } from '../packages/application/src/credit-service.js';
import { CashService } from '../packages/application/src/cash-service.js';
import { SalesService } from '../packages/application/src/sales-service.js';
import type { Customer } from '../packages/application/src/business-ports.js';
import { SyncService } from '../packages/application/src/sync-service.js';
import { SyncCoordinator } from '../packages/application/src/sync-coordinator.js';
import { DownloadService } from '../packages/application/src/download-service.js';
import { ApplicationError } from '../packages/application/src/application-error.js';
import type { SyncEnvelope,SyncReceipt } from '../packages/application/src/sync-ports.js';
import { atomicSyncPublication,mysqlSyncUnitOfWork } from '../packages/infrastructure/mysql/src/sync.js';
import { sqliteCoordinatorUnitOfWork } from '../packages/infrastructure/sqlite/src/sync-replica.js';
import { syncEnvelopeHash,syncHashValue } from '../packages/infrastructure/security/src/sync-validation.js';
import { syncGateway } from '../packages/infrastructure/security/src/sync-gateway.js';
import { hasCreditClockDifference } from '../packages/domain/src/credit.js';
import { buildApi } from '../apps/api/src/app.js';
import { createLogger } from '../packages/infrastructure/runtime/src/logger.js';
import { Value } from 'typebox/value';
import { SyncEnvelope as EnvelopeSchema,SyncReceipt as ReceiptSchema } from '../packages/contracts/src/sync.js';

test('venda após fiado: relógio avança, rejeição antiga é revalidada e envio HTTP não duplica após resposta perdida',{skip:!process.env.MYSQL_PASSWORD,timeout:120000},async()=>{
  const f=await syncFixture('b12_final'),unitOfWork=mysqlSyncUnitOfWork(f.store);
  let tick=0,legacy=true,loseSaleResponse=true,origin='';
  const clock={now:()=>new Date(Date.parse(f.now)+(++tick))},local={...f.localDeps,clock};
  const sync=new SyncService({...f.deps,unitOfWork,publication:atomicSyncPublication});
  const download=new DownloadService({unitOfWork,storeId:f.identity.store_id,clock:f.deps.clock,ids:f.deps.ids,digest:f.crypto.digest,hash:syncHashValue,bytes:v=>Buffer.byteLength(JSON.stringify(v))});
  const service={
    deviceState:(credential:string)=>sync.deviceState(credential),getReceipt:(credential:string,id:string)=>sync.getReceipt(credential,id),
    push:async(credential:string,events:SyncEnvelope[])=>{
      const e=events[0]!;
      if(legacy&&e.type==='credit.recorded.v1'){
        const receipt:SyncReceipt={operation_id:e.operation_id,device_id:e.device_id,device_seq:e.device_seq,payload_hash:e.payload_hash,status:'quarantined',code:'INVALID_CREDIT_EVENT',result:null};
        // Reproduce the durable receipt created by the previous equality check.
        await unitOfWork.run(async tx=>{await tx.business.lockScope();if(await tx.sync.inbox(e.operation_id))return;await tx.sync.insertInbox({operation_id:e.operation_id,store_id:e.store_id,device_id:e.device_id,device_seq:e.device_seq,payload_hash:e.payload_hash,envelope_hash:syncEnvelopeHash(e),envelope_json:JSON.stringify(e),receipt_json:JSON.stringify(receipt),state:'quarantined',received_at:f.deps.clock.now().toISOString()});await tx.audit.append({operation_id:e.operation_id,store_id:e.store_id,device_id:e.device_id,occurred_at:e.occurred_at_device,action:'sync.quarantined'});});
        return {items:[receipt]};
      }
      return sync.push(credential,events);
    },
  };
  const auth={service:f.auth,origin:'http://127.0.0.1',secureCookies:false,sync:service,download};
  const app=buildApi({environment:'production',logger:createLogger('sales-clock-test','silent'),ids:f.deps.ids,auth,getCompatibility:()=>({backend_version:'0.1.0',minimum_app_version:'0.1.0',supported_protocol_versions:[1]})});
  try{
    const customer=await new CatalogService(local).createCustomer(f.context,randomUUID(),{name:'Cliente relógio'}) as Customer;
    const credit=await new CreditService(local,async()=>f.device.code).record(f.context,randomUUID(),{customer_id:customer.id,kind:'increase',amount_cents:500,expected_version:0,reason:'Fiado antes da venda'});
    const session=(await new CashService(local).open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-25',time_zone:'UTC'})).session;
    const saleId=randomUUID(),completion=randomUUID(),sales=new SalesService(local,async()=>f.device.code);
    await sales.createDraft(f.context,randomUUID(),saleId,{customer_id:customer.id,note:null,discount_cents:0,items:[{id:randomUUID(),product_id:f.product.id,expected_product_version:1,quantity_milli:1000}]});
    await sales.complete(f.context,completion,{sale_id:saleId,session_id:session.id,expected_draft_version:1,expected_settings_version:2,payments:[{id:randomUUID(),method:'cash',applied_cents:100,tendered_cents:100,change_cents:0}]});
    const source=f.local.database.prepare('SELECT payload,occurred_at FROM operation_outbox WHERE operation_id=?').get(credit.entry.id) as {payload:string;occurred_at:string};
    assert.ok(hasCreditClockDifference('credit.recorded.v1',JSON.parse(source.payload),source.occurred_at));
    origin=await app.listen({host:'127.0.0.1',port:0});auth.origin=origin;
    const http=syncGateway(origin),sent=new Map<string,string>(),device={store_id:f.identity.store_id,device_id:f.device.id,device_credential:f.device.credential,code:f.device.code,grant_public_key:f.crypto.publicKey(),offline_enabled:false};
    const coordinator=new SyncCoordinator({unitOfWork:sqliteCoordinatorUnitOfWork(f.local),storeId:f.identity.store_id,deviceId:f.device.id,clock,ids:f.deps.ids,hashEnvelope:syncEnvelopeHash,validateEnvelope:v=>Value.Check(EnvelopeSchema,v),validateReceipt:v=>Value.Check(ReceiptSchema,v),random:()=>0,device:async()=>device,proof:async()=>undefined,maxPages:10,maxOperations:100,gateway:{...http,push:async(d,e)=>{
      const body=JSON.stringify(e),prior=sent.get(e.operation_id);if(prior)assert.equal(body,prior);else sent.set(e.operation_id,body);
      const receipt=await http.push(d,e);
      if(e.operation_id===completion&&loseSaleResponse){loseSaleResponse=false;throw new ApplicationError('SYNC_REMOTE_UNAVAILABLE','Resposta perdida após commit.','unavailable',true);}
      return receipt;
    }}});
    await coordinator.outbox.initialize();await coordinator.cycle();
    const blocked=await coordinator.outbox.getStatus(f.context);assert.equal(blocked.phase,'blocked');assert.equal(blocked.last_code,'INVALID_CREDIT_EVENT');
    assert.equal(await unitOfWork.run(tx=>tx.business.sale(saleId)),undefined);
    const before=f.local.database.prepare('SELECT envelope_json FROM sync_outbox WHERE operation_id=?').get(credit.entry.id) as {envelope_json:string};
    legacy=false;await coordinator.cycle();
    assert.equal((await coordinator.outbox.getStatus(f.context)).phase,'retry_wait');
    assert.ok(await unitOfWork.run(tx=>tx.business.sale(saleId)));
    assert.equal((await unitOfWork.run(tx=>tx.business.creditBalance(customer.id))).balance_cents,500);
    await coordinator.outbox.requestRetry(f.context);await coordinator.cycle();
    const done=await coordinator.outbox.getStatus(f.context);assert.equal(done.pending,0);assert.equal(done.phase,'idle');
    assert.equal(await f.count('sales'),3);assert.equal((await sync.getReceipt(f.device.credential,completion)).status,'applied');
    const after=f.local.database.prepare('SELECT envelope_json FROM sync_outbox WHERE operation_id=?').get(credit.entry.id) as {envelope_json:string};assert.equal(after.envelope_json,before.envelope_json);
    assert.equal((await unitOfWork.run(tx=>tx.business.creditEntries(customer.id,{limit:100}))).length,1);
    const frozen=JSON.parse(before.envelope_json) as SyncEnvelope;
    const altered=structuredClone(frozen);(altered.payload as {entry:{amount_cents:number}}).entry.amount_cents++;altered.payload_hash=syncEnvelopeHash(altered);
    assert.equal((await sync.push(f.device.credential,[altered])).items[0]!.code,'OPERATION_CONTENT_CONFLICT');
    await coordinator.cycle();assert.equal(await f.count('sales'),3);assert.equal((await coordinator.outbox.getStatus(f.context)).pending,0);
  }finally{await app.close();await f.close();}
});
