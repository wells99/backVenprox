import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir,writeFile } from 'node:fs/promises';
import { dirname,resolve } from 'node:path';
import { Value } from 'typebox/value';
import { financialFixture, fails } from './financial-fixture.js';
import { SqliteStore } from '../packages/infrastructure/sqlite/src/store.js';
import { SalesService } from '../packages/application/src/sales-service.js';
import { ReadService } from '../packages/application/src/read-service.js';
import { sqliteReadUnitOfWork } from '../packages/infrastructure/sqlite/src/reads.js';
import { readRepository } from '../packages/infrastructure/persistence/src/read-repository.js';
import { SalesPageResponse } from '../packages/contracts/src/reads.js';

test('histórico: 5.000 vendas, filtros globais, cursores estáveis e três consultas por página',{timeout:120000},async()=>{
 const f=await financialFixture('sqlite','b14');assert.ok(f.store instanceof SqliteStore);
 try{
  const db=f.store.database,sales=new SalesService(f.deps,async()=> 'CX01');
  const opened=await f.cash.open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-25',time_zone:'America/Sao_Paulo'});
  const saleId=randomUUID();await sales.createDraft(f.context,randomUUID(),saleId,{items:Array.from({length:4},(_,i)=>({id:randomUUID(),product_id:null,description:i===0?'Café 100%_=':'Item '+i,price_cents:100,quantity_milli:1000})),customer_id:null,note:null,discount_cents:0});
  await sales.complete(f.context,randomUUID(),{sale_id:saleId,session_id:opened.session.id,expected_draft_version:1,expected_settings_version:1,payments:[{id:randomUUID(),method:'cash',applied_cents:200,tendered_cents:200,change_cents:0},{id:randomUUID(),method:'pix',applied_cents:200,tendered_cents:200,change_cents:0}]});
  const template=db.prepare('SELECT * FROM sales WHERE id=?').get(saleId) as Record<string,unknown>,items=db.prepare('SELECT * FROM sale_items WHERE sale_id=?').all(saleId) as Record<string,unknown>[];
  const insert=(table:string,row:Record<string,unknown>)=>db.prepare(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(()=>'?').join(',')})`);
  const saleInsert=insert('sales',template),itemInsert=insert('sale_items',items[0]!);
  const paymentTemplate=db.prepare('SELECT * FROM sale_payments LIMIT 1').get() as Record<string,unknown>,paymentInsert=insert('sale_payments',paymentTemplate);
  db.prepare('INSERT INTO sync_received_rows VALUES(?,?,?)').run('auth_users',f.context.user_id,JSON.stringify({name:'Érica Operadora'}));
  db.transaction(()=>{
   for(let i=0;i<5000;i++){
    const id=randomUUID();saleInsert.run(...Object.values({...template,id,number:'CXQ-'+String(i).padStart(6,'0'),device_seq:String(i+10),completion_intention_id:randomUUID(),customer_name:'João QA',local_commit_at:new Date(Date.parse(f.context.authorized_at)+Math.floor(i/100)*1000).toISOString()}));
    for(const item of items)itemInsert.run(...Object.values({...item,id:randomUUID(),sale_id:id}));
    const methods=i%5===0?['cash','pix']:['cash','pix','credit','debit'].slice(i%4,i%4+1);
    for(const method of methods)paymentInsert.run(...Object.values({...paymentTemplate,id:randomUUID(),sale_id:id,method,applied_cents:400/methods.length,tendered_cents:400/methods.length,change_cents:0}));
   }
  })();
  let calls=0,maxPreviewRows=0;
  const actual=sqliteReadUnitOfWork(f.store),queries=new ReadService({unitOfWork:{run:work=>actual.run(tx=>work({...tx,read:readRepository({active:()=>{},forUpdate:'',run:async()=>{throw new Error('read only');},all:async(sql,values=[])=>{calls++;const result=db.prepare(sql).all(...values) as Record<string,unknown>[];if(sql.includes('ROW_NUMBER'))maxPreviewRows=Math.max(maxPreviewRows,result.length);return result;}},f.identity.store_id,f.identity.device_id)}))},storeId:f.identity.store_id,deviceId:f.identity.device_id,local:true,clock:f.deps.clock});
  calls=0;const first=await queries.sales(f.context,{limit:50});assert.equal(calls,3);assert.equal(first.items.length,50);assert.ok(maxPreviewRows<=153);assert.ok(Value.Check(SalesPageResponse,{data:first,meta:{request_id:'test'}}));
  const second=await queries.sales(f.context,{limit:50,after:first.next_cursor!});assert.equal(new Set([...first.items,...second.items].map(row=>row.id)).size,100);
  const oldest=await queries.sales(f.context,{limit:50,sort:'oldest'}),olderNext=await queries.sales(f.context,{limit:50,sort:'oldest',after:oldest.next_cursor!});assert.equal(new Set([...oldest.items,...olderNext.items].map(row=>row.id)).size,100);
  assert.equal((await queries.sales(f.context,{q:'CXQ-000042'})).items.length,1);
  for(const q of ['cafe','JOAO','ERICA','100%_='])assert.equal((await queries.sales(f.context,{q,limit:50})).items.length,50);
  for(const q of ['____',"%' OR 1=1 --"])assert.equal((await queries.sales(f.context,{q})).items.length,0);
  const mixed=await queries.sales(f.context,{payment:'mixed',q:'Joao',sort:'oldest',limit:50});assert.ok(mixed.items.length);for(const row of mixed.items){assert.deepEqual(row.payment_methods,['cash','pix']);assert.equal(row.item_count,4);assert.equal((row.item_preview as unknown[]).length,3)}
  for(const payment of ['cash','credit','debit','pix'] as const){const result=await queries.sales(f.context,{payment,limit:50});assert.ok(result.items.every(row=>(row.payment_methods as string[]).includes(payment)))}
  await assert.rejects(queries.sales(f.context,{q:'ab'}),fails('INVALID_SALES_SEARCH'));await assert.rejects(queries.sales({...f.context,permissions:[]}),fails('PERMISSION_DENIED'));
  const times=[];for(let i=0;i<5;i++){calls=0;const start=performance.now();await queries.sales(f.context,{payment:'mixed',q:'cafe',limit:50});times.push(performance.now()-start);assert.equal(calls,3)}
  assert.ok(Math.max(...times)<2000,'History query exceeded two seconds on the QA machine');
  const evidence=resolve('../front-Venprox/artifacts/vendas-2026-11-30/history-performance.json');await mkdir(dirname(evidence),{recursive:true});
  await writeFile(evidence,JSON.stringify({sales:5001,items:20004,page_size:50,queries_per_page:3,max_preview_rows:maxPreviewRows,query_ms:times,response_bytes:Buffer.byteLength(JSON.stringify(first)),no_remote_calls:true,schema_changed:false},null,2));
 }finally{await f.close();}
});
