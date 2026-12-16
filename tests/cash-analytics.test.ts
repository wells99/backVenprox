import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {Value} from 'typebox/value';
import {financialFixture,fails} from './financial-fixture.js';
import {SqliteStore} from '../packages/infrastructure/sqlite/src/store.js';
import {mysqlReadUnitOfWork} from '../packages/infrastructure/mysql/src/reads.js';
import {sqliteReadUnitOfWork} from '../packages/infrastructure/sqlite/src/reads.js';
import {ReadService} from '../packages/application/src/read-service.js';
import {SalesService} from '../packages/application/src/sales-service.js';
import {ReversalService} from '../packages/application/src/reversal-service.js';
import {CreditService} from '../packages/application/src/credit-service.js';
import {ClosureService} from '../packages/application/src/closure-service.js';
import {todayPeriod,safeCents} from '../packages/application/src/cash-analytics.js';
import {LocalCashRanking} from '../packages/application/src/local-cash-ranking.js';
import {ApplicationError} from '../packages/application/src/application-error.js';
import {CashSummary,CashRankingDelivery} from '../packages/contracts/src/cash-analytics.js';
import {readRepository} from '../packages/infrastructure/persistence/src/read-repository.js';
import type {ReadDependencies} from '../packages/application/src/read-ports.js';

for(const engine of ['sqlite','mysql'] as const)test(`resumo ${engine}: sessão inteira, misto/troco, cancelamento, ajustes e fiado vinculado sem dupla contagem`,{skip:engine==='mysql'&&!process.env.MYSQL_PASSWORD},async()=>{
 const f=await financialFixture(engine,'b14');
 try{
  const read=new ReadService({unitOfWork:f.store instanceof SqliteStore?sqliteReadUnitOfWork(f.store):mysqlReadUnitOfWork(f.store),storeId:f.identity.store_id,deviceId:f.identity.device_id,local:true,clock:f.deps.clock});
  const session=(await f.cash.open(f.context,randomUUID(),{opening_cents:1000,business_date:'2026-11-25',time_zone:'America/Sao_Paulo'})).session;
  const sales=new SalesService(f.deps,async()=>'CX01'),reversal=new ReversalService(f.deps),credit=new CreditService(f.deps,async()=>'CX01');
  let first='';
  for(let n=0;n<105;n++){
   const id=randomUUID();if(n===0)first=id;
   await sales.createDraft(f.context,randomUUID(),id,{customer_id:null,note:null,discount_cents:0,items:[{id:randomUUID(),product_id:null,description:'Venda QA',price_cents:200,quantity_milli:1000}]});
   await sales.complete(f.context,randomUUID(),{sale_id:id,session_id:session.id,expected_draft_version:1,expected_settings_version:1,payments:[{id:randomUUID(),method:'cash',applied_cents:100,tendered_cents:300,change_cents:200},{id:randomUUID(),method:'pix',applied_cents:100,tendered_cents:100,change_cents:0}]});
  }
  await reversal.reverse(f.context,randomUUID(),{sale_id:first,session_id:session.id,reason:'Cancelamento QA',payments:[{id:randomUUID(),method:'cash',amount_cents:200}]});
  await f.cash.register(f.context,randomUUID(),'supply',{session_id:session.id,amount_cents:500,reason:'Troco'});
  await f.cash.register(f.context,randomUUID(),'withdrawal',{session_id:session.id,amount_cents:300,reason:'Retirada'});
  const customer=await f.catalog.createCustomer(f.context,randomUUID(),{name:'Cliente QA'}) as {id:string};
  await credit.record(f.context,randomUUID(),{customer_id:customer.id,kind:'increase',amount_cents:9000,expected_version:0,reason:'Saldo'});
  const paid=await credit.record(f.context,randomUUID(),{customer_id:customer.id,kind:'receipt',amount_cents:3000,expected_version:1,reason:'Pagamento',session_id:session.id,method:'debit'});
  await credit.record(f.context,randomUUID(),{customer_id:customer.id,kind:'reversal',amount_cents:3000,expected_version:2,reason:'Reverter pagamento',reverses_id:paid.entry.id,session_id:session.id});
  await credit.record(f.context,randomUUID(),{customer_id:customer.id,kind:'decrease',amount_cents:700,expected_version:3,reason:'Pagamento',session_id:session.id,method:'credit'});
  const full=await read.cashSummary(f.context,session.id);
  assert.ok(Value.Check(CashSummary,full),JSON.stringify([...Value.Errors(CashSummary,full)]));
  assert.equal(full.sale_count,105);assert.equal(full.gross_sales_cents,21000);assert.equal(full.refunds_cents,200);assert.equal(full.net_sales_cents,20800);
  assert.equal(full.today_sales.gross_sales_cents,21000);assert.equal(full.today_sales.sale_count,105);
  assert.deepEqual(full.sales_receipts_by_method,{cash:10500,credit:0,debit:0,pix:10500});
  assert.deepEqual(full.credit_receipts_by_method,{cash:0,credit:700,debit:3000,pix:0});assert.equal(full.credit_reversals_by_method.debit,-3000);
  assert.equal(full.net_receipts_cents,21500);assert.equal(full.expected_by_method.cash,11500);assert.equal(full.expected_by_method.pix,10500);
  const page=await f.cash.movements(f.context,session.id,{limit:5,order:'recent'});assert.equal(page.items.length,5);assert.ok(page.next_cursor);
  assert.deepEqual(await read.cashSummary(f.context,session.id),full);
  const close=new ClosureService(f.deps),preview=(await close.preview(f.context,session.id)).preview;
  assert.deepEqual(full.expected_by_method,preview.expected_by_method);
  const report=await read.summary(f.context,{from:'2026-11-25T00:00:00.000Z',to:'2026-11-26T00:00:00.000Z',time_zone:'America/Sao_Paulo'});
  assert.equal(report.gross_sales_cents,full.gross_sales_cents+3700);assert.equal(report.refunds_cents,full.refunds_cents+3000);assert.equal(report.drawer_movement_cents,full.expected_by_method.cash);
  await close.close(f.context,randomUUID(),{session_id:session.id,expected_version:preview.session_version,expected_device_seq:preview.previous_device_seq,counted_by_method:preview.expected_by_method,reason:null});
  const next=(await f.cash.open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-25',time_zone:'UTC'})).session;
  assert.equal((await read.cashSummary(f.context,next.id)).today_sales.gross_sales_cents,21000);
  const id=(await f.rows('sales')).find(s=>s.id!==first&&s.id!==paid.entry.id&&Number(s.total_cents)===200)!.id as string;
  await reversal.reverse(f.context,randomUUID(),{sale_id:id,session_id:next.id,reason:'Restituição em outra sessão',payments:[{id:randomUUID(),method:'pix',amount_cents:200}]});
  assert.equal((await read.cashSummary(f.context,next.id)).net_sales_cents,-200);assert.equal((await read.cashSummary(f.context,session.id)).refunds_cents,200);
  await assert.rejects(read.cashSummary({...f.context,store_id:randomUUID()},session.id),fails('SCOPE_MISMATCH'));
  await assert.rejects(read.cashSummary({...f.context,permissions:[]},session.id),fails('PERMISSION_DENIED'));
  await assert.rejects(read.cashSummary(f.context,randomUUID()),fails('CASH_SESSION_NOT_FOUND'));
  const otherDevice=randomUUID(),otherTerminal=new ReadService({...read.deps,deviceId:otherDevice});await assert.rejects(otherTerminal.cashSummary({...f.context,device_id:otherDevice},session.id),fails('CASH_SESSION_NOT_FOUND'));
  await assert.rejects(read.cashRanking(f.context),fails('REMOTE_QUERY_ONLY'));
 }finally{await f.close();}
});

test('vendas brutas de hoje atravessam sessões, respeitam meia-noite local e não abatem restituições',async()=>{
 const f=await financialFixture('sqlite','b14');
 try{
  let at='2026-11-25T23:00:00.000Z';f.deps.clock.now=()=>new Date(at);f.context.expires_at='2026-12-01T00:00:00.000Z';
  const sales=new SalesService(f.deps,async()=>'CX01'),close=new ClosureService(f.deps);
  const read=new ReadService({unitOfWork:sqliteReadUnitOfWork(f.store as SqliteStore),storeId:f.identity.store_id,deviceId:f.identity.device_id,local:true,clock:f.deps.clock});
  const first=(await f.cash.open(f.context,randomUUID(),{opening_cents:1000,business_date:'2026-11-25',time_zone:'America/Sao_Paulo'})).session;
  async function sell(session:string,amount:number){const id=randomUUID();await sales.createDraft(f.context,randomUUID(),id,{items:[{id:randomUUID(),product_id:null,description:'Venda do dia',quantity_milli:1000,price_cents:amount}],customer_id:null,note:null,discount_cents:0});await sales.complete(f.context,randomUUID(),{sale_id:id,session_id:session,expected_draft_version:1,expected_settings_version:1,payments:[{id:randomUUID(),method:'pix',applied_cents:amount,tendered_cents:amount,change_cents:0}]});return id;}
  await sell(first.id,100);at='2026-11-26T02:59:59.999Z';await sell(first.id,200);
  assert.equal((await read.cashSummary(f.context,first.id)).today_sales.gross_sales_cents,300);
  at='2026-11-26T03:00:00.000Z';await sell(first.id,300);
  const afterMidnight=await read.cashSummary(f.context,first.id);
  assert.equal(afterMidnight.gross_sales_cents,600);assert.equal(afterMidnight.today_sales.gross_sales_cents,300);assert.equal(afterMidnight.today_sales.business_date,'2026-11-26');
  const preview=(await close.preview(f.context,first.id)).preview;
  await close.close(f.context,randomUUID(),{session_id:first.id,expected_version:preview.session_version,expected_device_seq:preview.previous_device_seq,counted_by_method:preview.expected_by_method,reason:null});
  const second=(await f.cash.open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-26',time_zone:'America/Sao_Paulo'})).session;
  const id=await sell(second.id,400);
  await new ReversalService(f.deps).reverse(f.context,randomUUID(),{sale_id:id,session_id:second.id,reason:'Restituição no dia',payments:[{id:randomUUID(),method:'pix',amount_cents:400}]});
  const result=await read.cashSummary(f.context,second.id);
  assert.equal(result.today_sales.gross_sales_cents,700);assert.equal(result.today_sales.sale_count,2);assert.equal(result.gross_sales_cents,400);assert.equal(result.net_sales_cents,0);assert.equal(result.expected_by_method.cash,0);
  // Consultar uma sessão anterior continua usando o dia atual, nunca o dia da abertura.
  assert.equal((await read.cashSummary(f.context,first.id)).today_sales.gross_sales_cents,700);
  at='2026-11-27T03:00:00.000Z';assert.equal((await read.cashSummary(f.context,second.id)).today_sales.gross_sales_cents,0);
 }finally{await f.close();}
});

test('hoje no fuso comercial inclui virada de data e dias de 23/25 horas',()=>{
 const before=todayPeriod('2026-12-14T02:59:59.999Z','America/Sao_Paulo'),after=todayPeriod('2026-12-14T03:00:00.000Z','America/Sao_Paulo');
 assert.equal(before.business_date,'2026-12-13');assert.equal(after.business_date,'2026-12-14');assert.equal(before.to,after.from);
 for(const [date,hours] of [['2026-03-08T12:00:00.000Z',23],['2026-11-01T12:00:00.000Z',25]] as const){const p=todayPeriod(date,'America/New_York');assert.equal(Date.parse(p.to)-Date.parse(p.from),hours*3600000);}
 assert.throws(()=>todayPeriod('2026-12-14T12:00:00.000Z','Mars/None'),fails('INVALID_TIME_ZONE'));
 assert.throws(()=>safeCents('9007199254740992'),fails('REPORT_OUT_OF_RANGE'));
});

test('ranking SQL remoto: agregado completo, empate estável, estorno pela data, fiado excluído e loja isolada',async()=>{
 const f=await financialFixture('sqlite','b14');
 try{
  assert.ok(f.store instanceof SqliteStore);const db=f.store.database,store=f.identity.store_id;
  db.exec('CREATE TABLE auth_devices(id TEXT,store_id TEXT,code TEXT,active INTEGER);CREATE TABLE server_terminal_reports(store_id TEXT,device_id TEXT,reported_at TEXT,status_json TEXT);CREATE TABLE server_inbox(store_id TEXT,device_id TEXT,state TEXT);');
  const devices=[f.identity.device_id,randomUUID(),randomUUID(),randomUUID()];
  devices.forEach((id,n)=>db.prepare('INSERT INTO auth_devices VALUES(?,?,?,1)').run(id,store,'CX0'+(n+1)));
  const makeUow=(tenant:string):ReadDependencies['unitOfWork']=>({run:work=>sqliteReadUnitOfWork(f.store as SqliteStore).run(tx=>work({...tx,read:readRepository({active:()=>{},forUpdate:'',all:async(q,v=[])=>db.prepare(q).all(...v) as Record<string,unknown>[],run:async()=>{}},tenant)}))});
  const at='2026-11-25T12:00:00.000Z',service=new ReadService({unitOfWork:makeUow(store),storeId:store,local:false,clock:f.deps.clock});
  assert.equal((await service.cashRanking(f.context)).items.length,0);
  const session=(await f.cash.open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-25',time_zone:'UTC'})).session;
  const sessions=new Map<string,string>([[devices[0]!,session.id]]);
  for(const device of devices.slice(1)){const id=randomUUID();sessions.set(device,id);await f.deps.unitOfWork.run(tx=>tx.business.insertCashSession({id,store_id:store,device_id:device,operator_id:f.context.user_id,opened_at:session.opened_at,business_date:session.business_date,time_zone:session.time_zone,opening_cents:0,status:'open',version:1}));}
  const sales=new SalesService(f.deps,async()=>'CX01');
  const template=randomUUID();await sales.createDraft(f.context,randomUUID(),template,{customer_id:null,note:null,discount_cents:0,items:[{id:randomUUID(),product_id:null,description:'QA',price_cents:100,quantity_milli:1000}]});
  await sales.complete(f.context,randomUUID(),{sale_id:template,session_id:session.id,expected_draft_version:1,expected_settings_version:1,payments:[{id:randomUUID(),method:'pix',applied_cents:100,tendered_cents:100,change_cents:0}]});
  const original=db.prepare('SELECT * FROM sales WHERE id=?').get(template) as Record<string,unknown>;
  const add=(device:string,total:number,at:string)=>{const row={...original,id:randomUUID(),device_id:device,session_id:sessions.get(device),device_seq:String(Math.floor(Math.random()*10000000)+1000),number:randomUUID(),completion_intention_id:randomUUID(),total_cents:total,subtotal_cents:total,tendered_cents:total,local_commit_at:at};db.prepare(`INSERT INTO sales(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(()=>'?').join(',')})`).run(...Object.values(row));return row.id;};
  // More than a page of tiny sales must beat a single larger one.
  for(let n=0;n<110;n++)add(devices[1]!,1,at);
  add(devices[2]!,110,at);add(devices[3]!,90,at);add(devices[3]!,9999,'2026-11-25T02:59:59.999Z');
  const ranking=await service.cashRanking(f.context);assert.deepEqual(ranking.items.map(r=>r.code),['CX02','CX03','CX01']);assert.deepEqual(ranking.items.map(r=>r.net_sales_cents),[110,110,100]);assert.equal(ranking.coverage.complete,false);assert.equal(ranking.coverage.incomplete_terminal_count,4);
  const credit=new CreditService(f.deps,async()=>'CX01'),customer=await f.catalog.createCustomer(f.context,randomUUID(),{name:'Ranking fiado'}) as {id:string};
  await credit.record(f.context,randomUUID(),{customer_id:customer.id,kind:'increase',amount_cents:50000,expected_version:0,reason:'Saldo'});
  const paid=await credit.record(f.context,randomUUID(),{customer_id:customer.id,kind:'receipt',amount_cents:50000,expected_version:1,reason:'Pago',session_id:session.id,method:'pix'});
  assert.deepEqual((await service.cashRanking(f.context)).items,ranking.items);
  await credit.record(f.context,randomUUID(),{customer_id:customer.id,kind:'reversal',amount_cents:50000,expected_version:2,reason:'Reversão',session_id:session.id,reverses_id:paid.entry.id});
  assert.deepEqual((await service.cashRanking(f.context)).items,ranking.items);
  await new ReversalService(f.deps).reverse(f.context,randomUUID(),{sale_id:template,session_id:session.id,reason:'Cancelamento',payments:[{id:randomUUID(),method:'pix',amount_cents:100}]});
  assert.deepEqual((await service.cashRanking(f.context)).items.map(r=>r.code),['CX02','CX03','CX04']);
  db.prepare('UPDATE sale_reversals SET occurred_at=? WHERE sale_id=?').run('2026-11-26T03:00:00.000Z',template);
  assert.deepEqual((await service.cashRanking(f.context)).items,ranking.items);
  const status=JSON.stringify({pending:0,in_flight:0,conflicts:0});devices.forEach(id=>db.prepare('INSERT INTO server_terminal_reports VALUES(?,?,?,?)').run(store,id,at,status));
  assert.equal((await service.cashRanking(f.context)).coverage.complete,true);
  db.prepare('UPDATE server_terminal_reports SET reported_at=? WHERE device_id=?').run('2026-11-25T11:57:59.999Z',devices[0]);
  db.prepare('UPDATE server_terminal_reports SET status_json=? WHERE device_id=?').run(JSON.stringify({pending:1,in_flight:0,conflicts:0}),devices[1]);
  assert.equal((await service.cashRanking(f.context)).coverage.incomplete_terminal_count,2);
  const otherStore=randomUUID(),other=new ReadService({...service.deps,unitOfWork:makeUow(otherStore),storeId:otherStore});assert.equal((await other.cashRanking({...f.context,store_id:other.deps.storeId})).items.length,0);
  await assert.rejects(service.cashRanking({...f.context,permissions:[]}),fails('PERMISSION_DENIED'));
  assert.ok(Value.Check(CashRankingDelivery,{ranking,cache_state:'fresh',reason:null}));
 }finally{await f.close();}
});

test('cache nativo: sem anterior, validade 60s, offline, data antiga, expiração e autorização',async()=>{
 const f=await financialFixture('sqlite','b14');
 try{
  let at='2026-11-25T12:00:00.000Z',calls=0,fail=false;
  const ranking={store_id:f.identity.store_id,scope:'server_received' as const,as_of:at,period:todayPeriod(at,'America/Sao_Paulo'),items:[],coverage:{terminal_count:1,incomplete_terminal_count:1,complete:false,recent_seconds:120 as const}};
  const service=new LocalCashRanking(f.identity.store_id,f.identity.device_id,{now:()=>new Date(at)},async()=>{calls++;if(fail)throw new ApplicationError('SYNC_REMOTE_UNAVAILABLE','Offline','unavailable');return ranking;});
  const offline={...f.context,authorization_origin:'offline' as const};
  assert.equal((await service.get(offline)).cache_state,'unavailable');assert.equal(calls,0);
  assert.equal((await service.get(f.context)).cache_state,'fresh');assert.equal((await service.get(f.context)).cache_state,'cached');assert.equal(calls,1);
  at='2026-11-25T12:01:01.000Z';fail=true;assert.equal((await service.get(f.context)).cache_state,'stale');assert.equal((await service.get(offline)).cache_state,'stale');
  at='2026-11-26T03:00:00.000Z';assert.equal((await service.get(offline)).ranking!.period.business_date,'2026-11-25');assert.equal((await service.get({...offline,user_id:randomUUID()})).ranking,null);
  await assert.rejects(service.get({...f.context,permissions:[]}),fails('PERMISSION_DENIED'));
  at='2026-11-26T12:00:00.000Z';assert.equal((await service.get({...offline,expires_at:'2026-11-27T00:00:00.000Z'})).cache_state,'stale');
  const revoked=new LocalCashRanking(f.identity.store_id,f.identity.device_id,{now:()=>new Date(at)},async()=>{throw new ApplicationError('PERMISSION_DENIED','Sem permissão','forbidden');});await assert.rejects(revoked.get({...f.context,expires_at:'2026-11-27T00:00:00.000Z'}),fails('PERMISSION_DENIED'));
  at='2026-11-26T12:00:00.001Z';assert.equal((await service.get({...offline,expires_at:'2026-11-27T00:00:00.000Z'})).cache_state,'unavailable');
 }finally{await f.close();}
});
