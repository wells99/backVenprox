import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { Customer } from '../packages/application/src/business-ports.js';
import { Value } from 'typebox/value';
import { financialFixture, fails } from './financial-fixture.js';
import { CreditService } from '../packages/application/src/credit-service.js';
import { CatalogService } from '../packages/application/src/catalog-service.js';
import { ReversalService } from '../packages/application/src/reversal-service.js';
import { CreditPaymentEvent } from '../packages/contracts/src/credit.js';
import { ReadService } from '../packages/application/src/read-service.js';
import { sqliteReadUnitOfWork } from '../packages/infrastructure/sqlite/src/reads.js';
import { SqliteStore } from '../packages/infrastructure/sqlite/src/store.js';

test('pagamento de R$4: venda, observações e caixa únicos; redução, quitação, replay e reversão',async()=>{
  const f=await financialFixture('sqlite','b14_ui_fix');
  try{
    const customer=await f.catalog.createCustomer(f.context,randomUUID(),{name:'Maria'}) as Customer,customer_id=customer.id;
    const credit=new CreditService(f.deps,async()=>'CX01');
    await credit.record(f.context,randomUUID(),{customer_id,kind:'increase',amount_cents:1000,reason:'Saldo inicial',expected_version:0});
    const session=(await f.cash.open(f.context,randomUUID(),{opening_cents:11000,business_date:'2026-11-25',time_zone:'UTC'})).session;
    const input={customer_id,kind:'decrease' as const,amount_cents:400,reason:'Parcela de novembro',expected_version:1,method:'cash' as const,session_id:session.id},id=randomUUID();
    const result=await credit.record(f.context,id,input);assert.deepEqual(await credit.record(f.context,id,input),result);
    assert.equal(result.balance_cents,600);assert.equal(await f.count('sales'),1);assert.equal(await f.count('stock_movements'),0);assert.equal(await f.count('cash_movements'),2);
    assert.equal((await f.cash.current(f.context)).session!.expected_by_method.cash,11400);
    const aggregate=await f.deps.unitOfWork.run(tx=>tx.business.sale(id));assert.equal(aggregate!.items[0]!.description,'Pagamento - Maria');assert.equal(aggregate!.sale.note,input.reason);assert.equal(aggregate!.payments[0]!.applied_cents,400);
    const event=(await f.rows('operation_outbox')).find(row=>row.operation_id===id)!;assert.equal(event.event_type,'credit.recorded.v2');assert.ok(Value.Check(CreditPaymentEvent,JSON.parse(String(event.payload))));
    await assert.rejects(new ReversalService(f.deps).reverse(f.context,randomUUID(),{sale_id:id,session_id:session.id,reason:'Direto',payments:[{id:randomUUID(),method:'cash',amount_cents:400}]}),fails('CREDIT_PAYMENT_REVERSAL_REQUIRED'));
    const reversalId=randomUUID(),reverse={customer_id,kind:'reversal' as const,amount_cents:400,reason:'Reabrir parcela',expected_version:2,reverses_id:id,session_id:session.id};
    const reversed=await credit.record(f.context,reversalId,reverse);assert.deepEqual(await credit.record(f.context,reversalId,reverse),reversed);assert.equal(reversed.balance_cents,1000);
    assert.equal((await f.cash.current(f.context)).session!.expected_by_method.cash,11000);assert.equal(await f.count('sale_reversals'),1);assert.equal(await f.count('cash_movements'),3);
    if(!(f.store instanceof SqliteStore))throw Error('SQLite fixture required');
    const query=new ReadService({unitOfWork:sqliteReadUnitOfWork(f.store),storeId:f.identity.store_id,deviceId:f.identity.device_id,local:true,clock:f.deps.clock});
    assert.equal(((await query.sale(f.context,id)).sale as Record<string,unknown>).credit_entry_id,id);
    const report=await query.summary(f.context,{from:'2026-11-25T00:00:00.000Z',to:'2026-11-26T00:00:00.000Z',time_zone:'UTC',group:'day'});
    assert.equal(report.gross_sales_cents,400);assert.equal(report.refunds_cents,400);assert.equal(report.net_movement_cents,0);assert.equal(report.other_receipts_by_method.cash,0);
    await credit.record(f.context,randomUUID(),{customer_id,kind:'receipt',amount_cents:1000,reason:'Quitação Pix',expected_version:3,method:'pix',session_id:session.id});
    assert.equal((await credit.history(f.context,customer_id)).balance_cents,0);assert.equal((await f.cash.current(f.context)).session!.expected_by_method.pix,1000);
  }finally{await f.close();}
});

test('categorias locais: criar/editar/inativar, idempotência, permissão e filtro antes da paginação',async()=>{
  const f=await financialFixture('sqlite','b14_ui_fix');
  try{
    const catalog=new CatalogService(f.deps),id=randomUUID(),category=await catalog.createCategory(f.context,id,{name:'Copos'});
    assert.deepEqual(await catalog.createCategory(f.context,id,{name:'Copos'}),category);
    await assert.rejects(catalog.createCategory({...f.context,permissions:['catalog.read']},randomUUID(),{name:'Negada'}),fails('PERMISSION_DENIED'));
    const category_id=String(category.id),other=await catalog.createCategory(f.context,randomUUID(),{name:'Outros'});
    for(let i=0;i<56;i++)await catalog.createProduct(f.context,randomUUID(),{name:'Produto '+String(i).padStart(3,'0'),internal_code:'P'+i,unit:'unit',price_cents:i,category_id:i>=53?category_id:i===52?null:String(other.id)});
    const first=await catalog.list(f.context,'products',{category_id,limit:2,sort:'name_asc'});assert.equal(first.items.length,2);assert.ok(first.next_cursor);
    const next=await catalog.list(f.context,'products',{category_id,limit:2,sort:'name_asc',after:first.next_cursor!});assert.equal(next.items.length,1);assert.equal(next.next_cursor,null);
    assert.ok([...first.items,...next.items].every(row=>row.category_id===category_id));
    assert.equal((await catalog.list(f.context,'products',{category_id:'none'})).items.length,1);
    assert.equal((await catalog.list(f.context,'products',{category_id,q:'055',active:true})).items.length,1);
    await catalog.updateCategory(f.context,category_id,randomUUID(),1,{name:'Copos novos',active:false});
    assert.equal((await catalog.list(f.context,'products',{category_id})).items.length,3);
    assert.equal((await catalog.get(f.context,'categories',category_id)).name,'Copos novos');
  }finally{await f.close();}
});
