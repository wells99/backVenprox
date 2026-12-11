import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { syncFixture } from './sync-fixture.js';
import { CatalogService } from '../packages/application/src/catalog-service.js';
import { CreditService } from '../packages/application/src/credit-service.js';
import type { Customer } from '../packages/application/src/business-ports.js';
import { CashService } from '../packages/application/src/cash-service.js';
import { SyncService } from '../packages/application/src/sync-service.js';
import type { SyncEnvelope } from '../packages/application/src/sync-ports.js';
import { DownloadService } from '../packages/application/src/download-service.js';
import { atomicSyncPublication } from '../packages/infrastructure/mysql/src/sync.js';
import { syncEnvelopeHash,syncHashValue } from '../packages/infrastructure/security/src/sync-validation.js';
import { SqliteStore } from '../packages/infrastructure/sqlite/src/store.js';
import { sqliteCoordinatorUnitOfWork } from '../packages/infrastructure/sqlite/src/sync-replica.js';
import { sqliteBusinessUnitOfWork } from '../packages/infrastructure/sqlite/src/business.js';

test('fiado SQLite → MySQL: autorização, caixa, replay, publicação e novo terminal', {skip:!process.env.MYSQL_PASSWORD,timeout:90000},async()=>{
  const f=await syncFixture('b18');let receiver:SqliteStore|undefined,restored:SqliteStore|undefined;
  try{
    const catalog=new CatalogService(f.localDeps);const category=await catalog.createCategory(f.context,randomUUID(),{name:'Categoria offline sincronizada'});
    const credit=new CreditService(f.localDeps,async()=>f.device.code),customer=await new CatalogService(f.localDeps).createCustomer(f.context,randomUUID(),{name:'Cliente fiado sincronizado'}) as Customer,customer_id=customer.id;
    const increase=await credit.record(f.context,randomUUID(),{customer_id,kind:'increase',amount_cents:10000,expected_version:0,reason:'Inicial offline'});
    const session=(await new CashService(f.localDeps).open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-25',time_zone:'UTC'})).session;
    const receipt=await credit.record(f.context,randomUUID(),{customer_id,kind:'receipt',amount_cents:2000,expected_version:1,reason:'Pix offline',method:'pix',session_id:session.id});
    await credit.record(f.context,randomUUID(),{customer_id,kind:'reversal',amount_cents:2000,expected_version:2,reason:'Reversão offline',reverses_id:receipt.entry.id,session_id:session.id});
    await credit.record(f.context,randomUUID(),{customer_id,kind:'receipt',amount_cents:1000,expected_version:3,reason:'Recebimento sem caixa',method:'cash'});
    const events=(f.local.database.prepare('SELECT * FROM operation_outbox ORDER BY device_seq').all() as Record<string,unknown>[]).map(row=>{
      const event:SyncEnvelope={protocol_version:1,payload_version:1,store_id:f.identity.store_id,device_id:f.device.id,operation_id:String(row.operation_id),device_seq:String(row.device_seq),type:String(row.event_type),occurred_at_device:String(row.occurred_at),origin_authorization:{context:JSON.parse(String(row.authorization_context)),signature:null},dependencies:[],payload:JSON.parse(String(row.payload)),payload_hash:''};event.payload_hash=syncEnvelopeHash(event);return event;
    });
    const receiving=await f.newDevice(),download=new DownloadService({unitOfWork:f.deps.unitOfWork as ConstructorParameters<typeof DownloadService>[0]['unitOfWork'],storeId:f.identity.store_id,clock:f.deps.clock,ids:f.deps.ids,digest:f.crypto.digest,hash:syncHashValue,bytes:v=>Buffer.byteLength(JSON.stringify(v))});
    const manifest=await download.createSnapshot(receiving.credential,'initial');assert.equal(manifest.modules.credit,1);assert.equal(manifest.schema_version,19);
    receiver=SqliteStore.open(f.directory+'/credit-receiver.db',{store_id:f.identity.store_id,device_id:receiving.id},true);await receiver.migrate();await receiver.provisionIdentity();
    const replica=sqliteCoordinatorUnitOfWork(receiver);await replica.run(async tx=>{await tx.sync.initialize();await tx.replica.stage(manifest);});
    for(const p of manifest.pages){const page=await download.page(receiving.credential,manifest.id,p.page);await replica.run(tx=>tx.replica.stagePage(manifest.id,page));}
    await replica.run(tx=>tx.replica.install(manifest.id));
    const sync=new SyncService({...f.deps,publication:atomicSyncPublication});
    const response=await sync.push(f.device.credential,events);assert.deepEqual(response.items.map(r=>r.status),events.map(()=> 'applied'));
    assert.deepEqual((await sync.push(f.device.credential,events)).items.map(r=>r.status),events.map(()=> 'duplicate'));
    assert.equal((await f.businessDeps.unitOfWork.run(tx=>tx.business.creditBalance(customer_id))).balance_cents,9000);
    assert.equal((await f.businessDeps.unitOfWork.run(tx=>tx.business.cashTotals(session.id))).pix,0);
    assert.ok(await f.businessDeps.unitOfWork.run(tx=>tx.business.creditEntry(increase.entry.id)));assert.equal((await f.businessDeps.unitOfWork.run(tx=>tx.business.category(String(category.id))))?.name,'Categoria offline sincronizada');
    const sale=await f.businessDeps.unitOfWork.run(tx=>tx.business.sale(receipt.entry.id));assert.equal(sale?.items[0]?.description,'Pagamento - Cliente fiado sincronizado');assert.equal(sale?.sale.note,'Pix offline');
    assert.ok(await f.businessDeps.unitOfWork.run(tx=>tx.business.reversalForSale(receipt.entry.id)));
    const changes=await download.changes(receiving.credential,manifest.cut_cursor,100);await replica.run(async tx=>{await tx.replica.apply(changes);await tx.replica.apply(changes);});
    assert.equal((await sqliteBusinessUnitOfWork(receiver).run(tx=>tx.business.creditBalance(customer_id))).balance_cents,9000);
    assert.ok(await sqliteBusinessUnitOfWork(receiver).run(tx=>tx.business.sale(receipt.entry.id)));assert.ok(await sqliteBusinessUnitOfWork(receiver).run(tx=>tx.business.reversalForSale(receipt.entry.id)));assert.deepEqual(receiver.database.pragma('foreign_key_check'),[]);
    assert.equal((await sqliteBusinessUnitOfWork(receiver).run(tx=>tx.business.creditBalance(customer_id))).version,4);
    const fresh=await f.newDevice(),snapshot=await download.createSnapshot(fresh.credential,'initial');
    restored=SqliteStore.open(f.directory+'/credit-snapshot-receiver.db',{store_id:f.identity.store_id,device_id:fresh.id},true);await restored.migrate();await restored.provisionIdentity();
    const restoration=sqliteCoordinatorUnitOfWork(restored);await restoration.run(async tx=>{await tx.sync.initialize();await tx.replica.stage(snapshot);});
    for(const p of snapshot.pages){const page=await download.page(fresh.credential,snapshot.id,p.page);await restoration.run(tx=>tx.replica.stagePage(snapshot.id,page));}
    await restoration.run(tx=>tx.replica.install(snapshot.id));
    const restoredBusiness=sqliteBusinessUnitOfWork(restored);
    assert.equal((await restoredBusiness.run(tx=>tx.business.sale(receipt.entry.id)))?.sale.note,'Pix offline');
    assert.ok(await restoredBusiness.run(tx=>tx.business.reversalForSale(receipt.entry.id)));
    assert.equal((await restoredBusiness.run(tx=>tx.business.creditBalance(customer_id))).balance_cents,9000);
    assert.deepEqual(restored.database.pragma('foreign_key_check'),[]);

  }finally{await restored?.close();await receiver?.close();await f.close();}
});
