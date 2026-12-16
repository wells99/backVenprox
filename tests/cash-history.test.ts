import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {Value} from 'typebox/value';
import {financialFixture,fails} from './financial-fixture.js';
import {CashService} from '../packages/application/src/cash-service.js';
import {SalesService} from '../packages/application/src/sales-service.js';
import {ClosureService} from '../packages/application/src/closure-service.js';
import {ReversalService} from '../packages/application/src/reversal-service.js';
import {CreditService} from '../packages/application/src/credit-service.js';
import {CashPage,CashResult} from '../packages/contracts/src/cash.js';
import {cashRepository} from '../packages/infrastructure/persistence/src/cash-repository.js';

for(const engine of ['sqlite','mysql'] as const)test(`histórico ${engine}: bruto por sessão, itens/meios sem duplicação, noite, fiado, fechamento e paginação`,{skip:engine==='mysql'&&!process.env.MYSQL_PASSWORD},async()=>{
 const f=await financialFixture(engine,'b14');
 try{
  let at='2026-11-25T23:00:00.000Z';f.deps.clock.now=()=>new Date(at);
  const sales=new SalesService(f.deps,async()=>'CX01'),close=new ClosureService(f.deps);
  const first=(await f.cash.open(f.context,randomUUID(),{opening_cents:10000,business_date:'2026-11-25',time_zone:'America/Sao_Paulo'})).session;
  const large=randomUUID();await sales.createDraft(f.context,randomUUID(),large,{items:Array.from({length:13},(_,n)=>({id:randomUUID(),product_id:null,description:'Item '+n,quantity_milli:1000,price_cents:n===12?80370:78000})),customer_id:null,note:null,discount_cents:0});
  await sales.complete(f.context,randomUUID(),{sale_id:large,session_id:first.id,expected_draft_version:1,expected_settings_version:1,payments:[{id:randomUUID(),method:'credit',applied_cents:1016370,tendered_cents:1016370,change_cents:0}]});
  at='2026-11-26T03:00:01.000Z';
  const secondSale=randomUUID();await sales.createDraft(f.context,randomUUID(),secondSale,{items:[{id:randomUUID(),product_id:null,description:'Misto após meia-noite',quantity_milli:1000,price_cents:200}],customer_id:null,note:null,discount_cents:0});
  await sales.complete(f.context,randomUUID(),{sale_id:secondSale,session_id:first.id,expected_draft_version:1,expected_settings_version:1,payments:[{id:randomUUID(),method:'cash',applied_cents:100,tendered_cents:100,change_cents:0},{id:randomUUID(),method:'pix',applied_cents:100,tendered_cents:100,change_cents:0}]});
  await new ReversalService(f.deps).reverse(f.context,randomUUID(),{sale_id:secondSale,session_id:first.id,reason:'Restituição',payments:[{id:randomUUID(),method:'cash',amount_cents:200}]});
  await f.cash.register(f.context,randomUUID(),'supply',{session_id:first.id,amount_cents:5000,reason:'Troco'});
  await f.cash.register(f.context,randomUUID(),'withdrawal',{session_id:first.id,amount_cents:1000,reason:'Retirada'});
  const customer=await f.catalog.createCustomer(f.context,randomUUID(),{name:'Cliente histórico'}) as {id:string};const credit=new CreditService(f.deps,async()=>'CX01');
  await credit.record(f.context,randomUUID(),{customer_id:customer.id,kind:'increase',amount_cents:9000,expected_version:0,reason:'Anotação'});
  await credit.record(f.context,randomUUID(),{customer_id:customer.id,kind:'receipt',amount_cents:3000,expected_version:1,reason:'Pagamento',session_id:first.id,method:'debit'});
  at='2026-11-26T03:10:00.000Z';const preview=(await close.preview(f.context,first.id)).preview;
  await close.close(f.context,randomUUID(),{session_id:first.id,expected_version:preview.session_version,expected_device_seq:preview.previous_device_seq,counted_by_method:preview.expected_by_method,reason:null});
  const second=(await f.cash.open(f.context,randomUUID(),{opening_cents:20000,business_date:'2026-11-26',time_zone:'America/Sao_Paulo'})).session;
  const firstPage=await f.cash.list(f.context,{limit:1}),secondPage=await f.cash.list(f.context,{limit:1,after:firstPage.next_cursor!});
  assert.ok(firstPage.next_cursor);assert.equal(secondPage.next_cursor,null);assert.ok(Value.Check(CashPage,{items:firstPage.items}));
  const all=[...firstPage.items,...secondPage.items],old=all.find(s=>s.id===first.id)!,current=all.find(s=>s.id===second.id)!;
  assert.equal(old.gross_sales_cents,1016570);assert.equal(old.sale_count,2);assert.equal(old.expected_by_method.cash,13900);assert.equal(old.closed_at,at);
  assert.equal(current.gross_sales_cents,0);assert.equal(current.sale_count,0);assert.equal(current.closed_at,null);assert.equal(current.expected_by_method.cash,20000);
  const detail=await f.cash.get(f.context,first.id);assert.deepEqual(detail.session,old);assert.ok(Value.Check(CashResult,{session:detail.session}));
  await assert.rejects(f.cash.list({...f.context,store_id:randomUUID()}),fails('SCOPE_MISMATCH'));
  await assert.rejects(f.cash.list({...f.context,permissions:[]}),fails('PERMISSION_DENIED'));
  const otherDevice=randomUUID(),other=new CashService({...f.deps,deviceId:otherDevice}),otherContext={...f.context,device_id:otherDevice};
  assert.deepEqual((await other.list(otherContext)).items,[]);await assert.rejects(other.get(otherContext,first.id),fails('CASH_SESSION_NOT_FOUND'));
  assert.equal((await f.cash.list(f.context,{device_id:otherDevice})).items.length,2);
 }finally{await f.close();}
});

test('agregação do histórico usa uma consulta para todos os IDs da página e valida faixa monetária',async()=>{
 const calls:{query:string;values:unknown[]}[]=[],ids=[randomUUID(),randomUUID()],store=randomUUID();let invalid=false;
 const repo=cashRepository({active(){},forUpdate:'',run:async()=>{throw Error('Read only');},all:async(query,values=[])=>{calls.push({query,values});return ids.map(id=>({id,gross_sales_cents:invalid?'9007199254740992':'1016370',sale_count:'2',closed_at:null}));}},store);
 assert.deepEqual(await repo.cashHistoryTotals([]),{});assert.equal(calls.length,0);
 const result=await repo.cashHistoryTotals(ids);assert.equal(calls.length,1);assert.deepEqual(calls[0]!.values,[store,...ids]);assert.equal(Object.keys(result).length,2);assert.equal(result[ids[0]!]!.gross_sales_cents,1016370);
 invalid=true;await assert.rejects(repo.cashHistoryTotals(ids),fails('CASH_TOTAL_OUT_OF_RANGE'));
});
