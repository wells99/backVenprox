import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {Value} from 'typebox/value';
import {syncFixture} from './sync-fixture.js';
import {fails} from './financial-fixture.js';
import {ReadService} from '../packages/application/src/read-service.js';
import {SyncService} from '../packages/application/src/sync-service.js';
import {mysqlReadUnitOfWork} from '../packages/infrastructure/mysql/src/reads.js';
import {atomicSyncPublication} from '../packages/infrastructure/mysql/src/sync.js';
import {buildApi} from '../apps/api/src/app.js';
import {createLogger} from '../packages/infrastructure/runtime/src/logger.js';
import {createCompatibilityPolicy} from '../packages/domain/src/compatibility.js';
import {createGetCompatibility} from '../packages/application/src/get-compatibility.js';
import {CashRankingResponse,CashSummaryResponse,type CashRankingData} from '../packages/contracts/src/cash-analytics.js';
import {syncHttpClient} from '../packages/infrastructure/security/src/sync-gateway.js';
import {LocalCashRanking} from '../packages/application/src/local-cash-ranking.js';

test('MySQL/HTTP: ranking recebido, DTO, autorização, cache nativo e resumo conciliado',{skip:!process.env.MYSQL_PASSWORD,timeout:120000},async()=>{
 const f=await syncFixture('b14');
 const read=new ReadService({unitOfWork:mysqlReadUnitOfWork(f.store),storeId:f.identity.store_id,local:false,clock:f.businessDeps.clock,digest:f.crypto.digest});
 const api=buildApi({logger:createLogger('cash-ranking-qa','silent'),ids:f.deps.ids,getCompatibility:createGetCompatibility(createCompatibilityPolicy('0.1.0',[1]),'0.1.0'),auth:{service:f.auth,origin:'http://localhost',secureCookies:false,reads:read}});
 try{
  await new SyncService({...f.deps,publication:atomicSyncPublication}).push(f.device.credential,f.events);
  await f.newDevice();
  const result=await read.cashRanking(f.context);assert.equal(result.items.length,1);assert.equal(result.items[0]!.gross_sales_cents,150);assert.equal(result.items[0]!.refunds_cents,100);assert.equal(result.items[0]!.net_sales_cents,50);assert.equal(result.coverage.terminal_count,2);assert.equal(result.coverage.incomplete_terminal_count,2);
  assert.deepEqual(await read.cashRanking({...f.context,permissions:['sales.read']}),result);
  const headers={cookie:`venprox_access=${f.login.access}`};
  const reply=await api.inject({url:'/api/v1/reports/cash-ranking',headers});assert.equal(reply.statusCode,200,reply.body);assert.ok(Value.Check(CashRankingResponse,reply.json()));assert.doesNotMatch(reply.body,/credential|authorization_context|status_json|password|report_json/);
  assert.equal((await api.inject('/api/v1/reports/cash-ranking')).statusCode,401);
  assert.equal((await api.inject({url:'/api/v1/reports/cash-ranking?store_id='+randomUUID(),headers})).statusCode,422);
  const summary=await api.inject({url:`/api/v1/cash-sessions/${f.sessionId}/summary`,headers});assert.equal(summary.statusCode,200,summary.body);assert.ok(Value.Check(CashSummaryResponse,summary.json()));
  const data=summary.json().data;assert.equal(data.gross_sales_cents,150);assert.equal(data.refunds_cents,0);assert.equal((await read.cashSummary(f.context,f.nextSessionId)).refunds_cents,100);assert.deepEqual(data.expected_by_method,(await read.closure(f.context,f.sessionId)).closure!.expected_by_method);
  await assert.rejects(read.cashRanking({...f.context,store_id:randomUUID()}),fails('SCOPE_MISMATCH'));
  await assert.rejects(read.cashRanking({...f.context,permissions:[]}),fails('PERMISSION_DENIED'));
  const origin=await api.listen({host:'127.0.0.1',port:0}),request=syncHttpClient(origin,undefined,f.identity.store_id);
  const device={store_id:f.identity.store_id,device_id:f.device.id,code:f.device.code,device_credential:f.device.credential,grant_public_key:'unused',session:{cookies:headers.cookie,csrf:'unused'}};
  const native=new LocalCashRanking(f.identity.store_id,f.device.id,f.businessDeps.clock,async()=>((await request('/api/v1/reports/cash-ranking',device,CashRankingResponse,undefined,true)).data as {ranking:CashRankingData}).ranking);
  assert.deepEqual((await native.get(f.context)).ranking,result);assert.equal((await native.get(f.context)).cache_state,'cached');
  const report={download_cursor:'0',pending:0,in_flight:0,acknowledged:0,conflicts:0,oldest_pending_at:null,last_receipt_at:null,phase:'idle',last_code:null,automatic_sync_enabled:true,schema_version:20,protocol_version:1 as const};await read.report(f.device.credential,report);assert.equal((await read.cashRanking(f.context)).coverage.incomplete_terminal_count,1);await read.report(f.device.credential,{...report,pending:1});assert.equal((await read.cashRanking(f.context)).coverage.incomplete_terminal_count,2);
 }finally{await api.close();await f.close();}
});
