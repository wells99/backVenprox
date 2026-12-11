import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { Value } from 'typebox/value';
import type { Customer } from '../packages/application/src/business-ports.js';
import { CreditService } from '../packages/application/src/credit-service.js';
import type { CreditInput } from '../packages/application/src/credit-ports.js';
import { ClosureService } from '../packages/application/src/closure-service.js';
import { CreditHistory,CreditEvent } from '../packages/contracts/src/credit.js';
import { financialFixture,fails } from './financial-fixture.js';
import { sqliteBusinessUnitOfWork } from '../packages/infrastructure/sqlite/src/business.js';
import { SqliteStore } from '../packages/infrastructure/sqlite/src/store.js';
import { sqliteMigrations } from '../migrations/sqlite/registry.js';
import { SyncHandlers } from '../packages/application/src/sync-handlers.js';
import type { SyncDependencies,SyncEnvelope,SyncTransaction } from '../packages/application/src/sync-ports.js';
import { syncHashValue } from '../packages/infrastructure/security/src/sync-validation.js';
import { sqliteCoordinatorUnitOfWork } from '../packages/infrastructure/sqlite/src/sync-replica.js';
import type { SnapshotManifest } from '../packages/application/src/publication-ports.js';

for(const engine of ['sqlite','mysql'] as const)test(`fiado ${engine}: livro, caixa, reversões, replay e concorrência`,{skip:engine==='mysql'&&!process.env.MYSQL_PASSWORD},async()=>{
  const f=await financialFixture(engine,'b14_ui_fix');
  try{
    const credit=new CreditService(f.deps,async()=> 'CX01'),customer=await f.catalog.createCustomer(f.context,randomUUID(),{name:'Cliente do fiado'}) as Customer,customer_id=String(customer.id);
    const input=(kind:CreditInput['kind'],amount_cents:number,expected_version:number,extra:Partial<CreditInput>={}):CreditInput=>({customer_id,kind,amount_cents,expected_version,reason:'Teste de fiado',...extra});
    const id=randomUUID(),increase=input('increase',10000,0);
    const first=await credit.record(f.context,id,increase);
    assert.deepEqual(await credit.record(f.context,id,increase),first);
    await assert.rejects(credit.record(f.context,id,{...increase,amount_cents:11000}),fails('IDEMPOTENCY_CONFLICT'));
    await assert.rejects(credit.record({...f.context,permissions:['catalog.read']},randomUUID(),input('increase',1,1)),fails('PERMISSION_DENIED'));
    await assert.rejects(credit.record(f.context,randomUUID(),input('decrease',10001,1)),fails('CREDIT_INSUFFICIENT_BALANCE'));
    await assert.rejects(credit.record(f.context,randomUUID(),input('receipt',1,1,{method:'cash',session_id:randomUUID()})),fails('CASH_SESSION_REQUIRED'));
    assert.equal((await credit.history(f.context,customer_id)).balance_cents,10000);
    const beforeCash=await f.count('cash_movements');
    const receipt=await credit.record(f.context,randomUUID(),input('receipt',2000,1,{method:'cash'}));
    assert.equal(receipt.balance_cents,8000);assert.equal(await f.count('cash_movements'),beforeCash);
    const session=(await f.cash.open(f.context,randomUUID(),{opening_cents:1000,business_date:'2026-11-25',time_zone:'UTC'})).session;
    const pix=await credit.record(f.context,randomUUID(),input('receipt',3000,2,{method:'pix',session_id:session.id}));
    assert.deepEqual((await f.cash.current(f.context)).session!.expected_by_method,{cash:1000,credit:0,debit:0,pix:3000});
    const closure=new ClosureService(f.deps),preview=(await closure.preview(f.context,session.id)).preview;
    await closure.close(f.context,randomUUID(),{session_id:session.id,expected_version:preview.session_version,expected_device_seq:preview.previous_device_seq,counted_by_method:preview.expected_by_method,reason:null});
    await assert.rejects(credit.record(f.context,randomUUID(),input('reversal',3000,3,{reverses_id:pix.entry.id,session_id:session.id})),fails('CASH_SESSION_REQUIRED'));
    const next=(await f.cash.open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-25',time_zone:'UTC'})).session;
    await credit.record(f.context,randomUUID(),input('reversal',3000,3,{reverses_id:pix.entry.id,session_id:next.id}));
    assert.deepEqual((await f.cash.current(f.context)).session!.expected_by_method,{cash:0,credit:0,debit:0,pix:-3000});
    assert.deepEqual((await f.cash.get(f.context,session.id)).session.expected_by_method,preview.expected_by_method);
    await assert.rejects(credit.record(f.context,randomUUID(),input('reversal',3000,4,{reverses_id:pix.entry.id,session_id:next.id})),fails('CREDIT_ALREADY_REVERSED'));
    const competing=await Promise.allSettled([credit.record(f.context,randomUUID(),input('decrease',1,4)),credit.record(f.context,randomUUID(),input('decrease',1,4))]);
    assert.equal(competing.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(competing.filter(r=>r.status==='rejected').length,1);
    const history=await credit.history(f.context,customer_id);assert.ok(Value.Check(CreditHistory,history));assert.equal(history.balance_cents,7999);
    assert.equal(history.items.find(e=>e.id===pix.entry.id)?.reversed_by!==null,true);
    await credit.record(f.context,randomUUID(),input('receipt',7999,5,{method:'debit'}));
    assert.equal((await credit.history(f.context,customer_id)).balance_cents,0);
    assert.equal(await f.count('sales'),1);assert.equal(await f.count('stock_movements'),0);
    const entries=await f.rows('credit_entries');assert.equal(entries.length,6);
    const all:string[]=[],seen=new Set<string>();let after:string|undefined;
    do{const page=await credit.history(f.context,customer_id,{limit:2,...(after?{after}:{})});all.push(...page.items.map(e=>e.id));after=page.next_cursor??undefined;if(after){assert.equal(seen.has(after),false);seen.add(after);}}while(after);
    assert.equal(new Set(all).size,entries.length);
  }finally{await f.close();}
});

test('fiado SQLite: rollback após caixa/livro/outbox e migração 18 → 19 preservam dados',async()=>{
  const f=await financialFixture('sqlite','b14_ui_fix');
  try{
    assert.ok(f.store instanceof SqliteStore);
    const credit=new CreditService(f.deps,async()=> 'CX01'),customer=await f.catalog.createCustomer(f.context,randomUUID(),{name:'Cliente rollback'}) as Customer,customer_id=String(customer.id);
    const input:CreditInput={customer_id,kind:'increase',amount_cents:1000,reason:'Inicial',expected_version:0};
    await credit.record(f.context,randomUUID(),input);
    const session=(await f.cash.open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-25',time_zone:'UTC'})).session;
    for(const target of ['credit_entries','operation_outbox','audit_log']){
      const before=await Promise.all(['sales','sale_items','sale_payments','credit_entries','cash_movements','operation_outbox','audit_log'].map(table=>f.count(table)));
      f.store.database.exec(`CREATE TRIGGER fail_credit BEFORE INSERT ON ${target} BEGIN SELECT RAISE(ABORT,'credit rollback'); END`);
      await assert.rejects(credit.record(f.context,randomUUID(),{...input,kind:'receipt',amount_cents:100,expected_version:1,method:'cash',session_id:session.id}));
      f.store.database.exec('DROP TRIGGER fail_credit');
      assert.deepEqual(await Promise.all(['sales','sale_items','sale_payments','credit_entries','cash_movements','operation_outbox','audit_log'].map(table=>f.count(table))),before);
      assert.equal((await credit.history(f.context,customer_id)).balance_cents,1000);
    }
  }finally{await f.close();}
  const old=await financialFixture('sqlite','b14_ui_fix',18);
  try{
    assert.ok(old.store instanceof SqliteStore);const session={id:randomUUID()};
    old.store.database.prepare('INSERT INTO cash_sessions VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(session.id,old.identity.store_id,old.identity.device_id,old.context.user_id,'2026-11-25T12:00:00.000Z','2026-11-25','UTC',100,'open',1,old.identity.device_id);
    old.store.database.prepare('INSERT INTO cash_movements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),old.identity.store_id,session.id,old.identity.device_id,old.context.user_id,randomUUID(),session.id,session.id,'opening','cash',100,'Abertura','2026-11-25T12:00:00.000Z');
    const saved=await old.rows('cash_movements');await old.store.migrate();assert.equal(old.store.status().schema_version,19);
    assert.deepEqual(await old.rows('cash_movements'),saved);assert.equal((await old.cash.current(old.context)).session!.id,session.id);
    assert.equal(old.store.database.pragma('integrity_check',{simple:true}),'ok');assert.deepEqual(old.store.database.pragma('foreign_key_check'),[]);
    assert.ok((await readdir(old.directory)).some(name=>name.includes('before-migration')));
    assert.equal(sqliteMigrations.at(-1)!.version,19);
  }finally{await old.close();}
});

test('fiado: eventos recebidos, download idempotente e snapshot restauram o livro',async()=>{
  const f=await financialFixture('sqlite','b14_ui_fix');
  const receiver=SqliteStore.open(f.directory+'/receiver.db',{store_id:f.identity.store_id,device_id:randomUUID()},true);
  try{
    await receiver.migrate();await receiver.provisionIdentity();
    const credit=new CreditService(f.deps,async()=> 'CX01'),customer=await f.catalog.createCustomer(f.context,randomUUID(),{name:'Cliente sync'}) as Customer,customer_id=String(customer.id);
    await credit.record(f.context,randomUUID(),{customer_id,kind:'increase',amount_cents:1000,reason:'Inicial offline',expected_version:0});
    await credit.record(f.context,randomUUID(),{customer_id,kind:'receipt',amount_cents:200,reason:'Parcial offline',expected_version:1,method:'pix'});
    const source=(await f.rows('operation_outbox')).filter(r=>r.event_type==='credit.recorded.v1');
    for(const row of source)assert.ok(Value.Check(CreditEvent,JSON.parse(String(row.payload))));
    const uow=sqliteCoordinatorUnitOfWork(receiver),customerRow=(await f.rows('customers'))[0]!,records=[{table:'customers',value:customerRow}];
    const page={page:0,records,checksum:syncHashValue(records)},id=randomUUID();
    const manifest:SnapshotManifest={id,store_id:f.identity.store_id,device_id:receiver.identity.device_id!,kind:'initial',state:'ready',cut_cursor:'0',created_at:'2026-11-25T12:00:00.000Z',expires_at:'2026-11-25T13:00:00.000Z',schema_version:19,protocol_version:1,event_version:2,device_received_seq:'0',modules:{catalog:1,credit:1},counts:{customers:1},pages:[{page:0,records:1,checksum:page.checksum}],checksum:syncHashValue([page.checksum]),bytes:1000,capture_ms:1};
    await uow.run(async tx=>{await tx.sync.initialize();await tx.replica.stage(manifest);await tx.replica.stagePage(id,page);await tx.replica.install(id);});
    const deps={clock:f.deps.clock,hashValue:syncHashValue} as SyncDependencies;
    for(const row of source){
      const entry=JSON.parse(String(row.payload));
      const event:SyncEnvelope={protocol_version:1,payload_version:1,store_id:f.identity.store_id,device_id:f.identity.device_id,operation_id:entry.entry.id,device_seq:String(row.device_seq),type:'credit.recorded.v1',occurred_at_device:entry.entry.occurred_at,origin_authorization:{context:f.context,signature:null},dependencies:[],payload:entry,payload_hash:''};
      await sqliteBusinessUnitOfWork(receiver).run(tx=>new SyncHandlers(deps).apply(tx as SyncTransaction,event,'CX01'));
    }
    const changes=source.map((row,i)=>({cursor:String(i+1),event_version:2 as const,required:true,operation_id:String(row.operation_id),type:String(row.event_type),source:'device' as const,origin:{device_id:f.identity.device_id,device_seq:String(row.device_seq)},published_at:String(row.occurred_at),payload:JSON.parse(String(row.payload)),projection:{stock_deltas:[]}}));
    const download={items:changes,next_cursor:String(changes.length),retention_floor:'0',has_more:false,protocol_version:1 as const,event_version:2 as const};
    await uow.run(async tx=>{await tx.replica.apply(download);await tx.replica.apply(download);});
    const balance=receiver.database.prepare('SELECT SUM(delta_cents) AS n,COUNT(*) AS count FROM credit_entries').get() as {n:number;count:number};assert.deepEqual(balance,{n:800,count:2});
    // Exercise the receiver's business validation against fresh ledger state.
    const second=JSON.parse(String(source[1]!.payload));
    const event:SyncEnvelope={protocol_version:1,payload_version:1,store_id:f.identity.store_id,device_id:f.identity.device_id,operation_id:second.entry.id,device_seq:'2',type:'credit.recorded.v1',occurred_at_device:second.entry.occurred_at,origin_authorization:{context:f.context,signature:null},dependencies:[],payload:second,payload_hash:''};
    await f.deps.unitOfWork.run(async tx=>{await assert.rejects(new SyncHandlers(deps).apply({...tx} as SyncTransaction,event,'CX01'));});
  }finally{await receiver.close();await f.close();}
});
