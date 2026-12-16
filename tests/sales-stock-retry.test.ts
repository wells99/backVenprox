import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {financialFixture,fails} from './financial-fixture.js';
import {SalesService} from '../packages/application/src/sales-service.js';
import type {Product} from '../packages/application/src/business-ports.js';

test('recusa de estoque reverte tudo; rascunho corrigido vende impressora com saldo e replay não duplica baixa',async()=>{
 const f=await financialFixture('sqlite','b08');
 try{
  const empty=await f.catalog.createProduct(f.context,randomUUID(),{name:'Sem saldo',internal_code:'EMPTY',unit:'unit',price_cents:100}) as Product;
  const printer=await f.catalog.createProduct(f.context,randomUUID(),{name:'Impressora multifuncional',internal_code:'INFO-DEMO-025',unit:'unit',price_cents:200,barcodes:['7891234567890']}) as Product;
  await f.stock.registerEntry(f.context,randomUUID(),{product_id:printer.id,quantity_milli:2000,unit_cost_cents:null,reason:'Entrada anterior à venda'});
  await f.deps.unitOfWork.run(async tx=>{const settings=await tx.business.settings();await tx.business.saveSettings({...settings,stock_policy:'require_stock',version:2});});
  for(const q of ['impressora','INFO-DEMO-025','7891234567890']){
   const result=await f.stock.balances(f.context,{q});assert.equal(result.items.length,1);assert.equal(result.items[0]!.product_id,printer.id);assert.equal(result.items[0]!.quantity_milli,2000);
  }
  const session=(await f.cash.open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-25',time_zone:'America/Sao_Paulo'})).session;
  const service=new SalesService(f.deps,async()=>'CX01'),id=randomUUID(),line=(product:Product,quantity=1000)=>({id:randomUUID(),product_id:product.id,expected_product_version:product.version,quantity_milli:quantity});
  await service.createDraft(f.context,randomUUID(),id,{items:[line(empty)],customer_id:null,note:null,discount_cents:0});
  const before=Object.fromEntries(await Promise.all(['sales','sale_items','sale_payments','stock_movements','cash_movements','operation_outbox'].map(async table=>[table,await f.count(table)])));
  const input=(version:number,amount:number)=>({sale_id:id,session_id:session.id,expected_draft_version:version,expected_settings_version:2,payments:[{id:randomUUID(),method:'cash' as const,applied_cents:amount,tendered_cents:amount,change_cents:0}]});
  await assert.rejects(service.complete(f.context,randomUUID(),input(1,100)),fails('INSUFFICIENT_LOCAL_STOCK'));
  for(const [table,count] of Object.entries(before))assert.equal(await f.count(table),count);
  await service.updateDraft(f.context,randomUUID(),id,1,{items:[line(printer)],customer_id:null,note:null,discount_cents:0});
  const intention=randomUUID(),command=input(2,200),result=await service.complete(f.context,intention,command);
  assert.equal(result.completion!.sale.items[0]!.product_id,printer.id);
  assert.equal((await f.stock.balances(f.context,{product_id:printer.id})).items[0]!.quantity_milli,1000);
  assert.deepEqual(await service.complete(f.context,intention,command),result);
  assert.equal((await f.stock.balances(f.context,{product_id:printer.id})).items[0]!.quantity_milli,1000);
 }finally{await f.close();}
});
