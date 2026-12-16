import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {Value} from 'typebox/value';
import {financialFixture,fails} from './financial-fixture.js';
import {CatalogService} from '../packages/application/src/catalog-service.js';
import {LocalSyncService} from '../packages/application/src/local-sync-service.js';
import {sqliteLocalSyncUnitOfWork} from '../packages/infrastructure/sqlite/src/local-sync.js';
import {sqliteCoordinatorUnitOfWork} from '../packages/infrastructure/sqlite/src/sync-replica.js';
import {settingsRequests} from '../packages/infrastructure/sqlite/src/settings-requests.js';
import {syncHashValue,syncEnvelopeHash} from '../packages/infrastructure/security/src/sync-validation.js';
import {SyncEnvelope,SyncReceipt} from '../packages/contracts/src/sync.js';
import {Settings,BusinessIpcResponse,businessEnvelope} from '../packages/contracts/src/catalog-stock.js';
import type {SnapshotManifest,SnapshotRecord} from '../packages/application/src/publication-ports.js';
import {SqliteStore} from '../packages/infrastructure/sqlite/src/store.js';

test('settings.get separa envio, recebimento, aceitação e conflito sem modificar as operações',async()=>{
  const f=await financialFixture('sqlite','b14');
  try{
    assert.ok(f.store instanceof SqliteStore);
    const catalog=new CatalogService(f.deps),first=randomUUID(),second=randomUUID();
    assert.deepEqual((await catalog.settings(f.context)).requests,{items:[],has_more:false});
    await catalog.changeSettings(f.context,first,1,{stock_policy:'require_stock',strict_scope:'local_terminal'});
    await catalog.changeSettings(f.context,first,1,{stock_policy:'require_stock',strict_scope:'local_terminal'}); // Exact replay remains valid.
    await assert.rejects(catalog.changeSettings(f.context,second,1,{stock_policy:'require_stock',strict_scope:'local_terminal'}),fails('SETTINGS_PROPOSAL_PENDING'));
    // Reproduce historical duplicate proposals without weakening the new production guard.
    const legacy=(await f.rows('catalog_proposals'))[0]!;
    f.store.database.prepare('DELETE FROM catalog_proposals WHERE intention_id=?').run(first);
    await catalog.changeSettings(f.context,second,1,{stock_policy:'require_stock',strict_scope:'local_terminal'});
    f.store.database.prepare('INSERT INTO catalog_proposals VALUES(?,?,?,?,?,?,?,?,?)').run(...Object.values(legacy));
    let result=await catalog.settings(f.context);
    assert.ok(Value.Check(Settings,result));assert.ok(Value.Check(BusinessIpcResponse,businessEnvelope(result,'settings-state-test')));assert.ok(result.requests!.items.every(r=>r.state==='awaiting_send'));
    assert.equal(result.store.stock_policy,'permissive');
    const service=new LocalSyncService({...f.deps,deviceId:f.identity.device_id,unitOfWork:sqliteLocalSyncUnitOfWork(f.store),hashEnvelope:syncEnvelopeHash,validateEnvelope:v=>Value.Check(SyncEnvelope,v),validateReceipt:v=>Value.Check(SyncReceipt,v),random:()=>1});
    await service.initialize();
    for(let row=await service.prepareNext();row;row=await service.prepareNext()){
      const envelope=await service.markSending(row.operation_id);
      await service.acceptReceipt(row.operation_id,{operation_id:row.operation_id,device_id:envelope.device_id,device_seq:envelope.device_seq,payload_hash:envelope.payload_hash,status:'applied',code:'APPLIED',result:{entity_id:f.identity.store_id,received_at:f.context.authorized_at,reconciliation:'not_applicable'}});
    }
    result=await catalog.settings(f.context);
    assert.equal((await service.getStatus(f.context)).pending,0);
    assert.ok(result.requests!.items.every(r=>r.state==='awaiting_confirmation'));
    assert.equal(result.store.stock_policy,'permissive');
    f.store.database.prepare('UPDATE sync_runtime SET initialized=1').run();
    const resolution=randomUUID(),settings={...await f.deps.unitOfWork.run(tx=>tx.business.settings()),version:2,stock_policy:'require_stock' as const};
    await sqliteCoordinatorUnitOfWork(f.store).run(tx=>tx.replica.apply({protocol_version:1,event_version:2,retention_floor:'0',has_more:false,next_cursor:'1',items:[{cursor:'1',event_version:2,required:true,operation_id:resolution,type:'settings.updated.v1',source:'web',origin:null,published_at:f.context.authorized_at,payload:{base_version:1,settings},projection:{stock_deltas:[],proposal_outcome:{operation_id:first,resolution_id:resolution,outcome:'accepted'}}}]}));
    const tables=['operation_outbox','sync_outbox','store_settings','catalog_proposals','sync_catalog_conflicts','sync_proposal_outcomes','audit_log'];
    const before=await Promise.all(tables.map(table=>f.rows(table)));
    result=await catalog.settings(f.context);
    assert.equal(result.requests!.items.find(r=>r.intention_id===first)!.state,'confirmed');
    assert.equal(result.requests!.items.find(r=>r.intention_id===first)!.code,null);
    assert.equal((await f.rows('catalog_proposals')).find(p=>p.intention_id===first)!.status,'pending');
    const conflict=result.requests!.items.find(r=>r.intention_id===second)!;
    assert.equal(conflict.state,'conflict');assert.equal(conflict.code,'CATALOG_VERSION_CONFLICT');assert.equal(conflict.delivery_state,'acknowledged');
    const status=await service.getStatus(f.context);assert.equal(status.pending,0);assert.equal(status.conflicts,1);assert.equal(status.last_code,null);
    assert.equal(result.store.stock_policy,'require_stock');assert.ok(Value.Check(Settings,result));
    await catalog.settings(f.context);
    assert.deepEqual(await Promise.all(tables.map(table=>f.rows(table))),before);
    assert.doesNotMatch(JSON.stringify(result.requests),/authorization_context|envelope_json|actor_id|ciphertext|receipt_json/);
    // A rejected outcome is also distinct from a received proposal or raw conflict.
    f.store.database.prepare('INSERT INTO sync_proposal_outcomes VALUES(?,?,?)').run(second,randomUUID(),'rejected');
    assert.equal((await catalog.settings(f.context)).requests!.items.find(r=>r.intention_id===second)!.state,'rejected');
  }finally{await f.close();}
});

test('consulta de configuração respeita permissão/loja e não acrescenta metadados locais à web',async()=>{
  const f=await financialFixture('sqlite','b14');
  try{
    assert.ok(f.store instanceof SqliteStore);
    const local=new CatalogService(f.deps);await local.settings(f.context);
    await assert.rejects(local.settings({...f.context,permissions:[]}),fails('PERMISSION_DENIED'));
    await assert.rejects(local.settings({...f.context,store_id:randomUUID()}),fails('SCOPE_MISMATCH'));
    assert.deepEqual(settingsRequests(f.store.database,randomUUID(),f.identity.device_id),{items:[],has_more:false});
    const web=await new CatalogService({...f.deps,local:false,remoteWritesEnabled:true}).settings(f.context);
    assert.equal('requests' in web,false);assert.equal('terminal' in web,false);assert.ok(Value.Check(Settings,web));
  }finally{await f.close();}
});

test('histórico limita a consulta e explicita registros antigos sem comprovação de transporte',async()=>{
  const f=await financialFixture('sqlite','b14');
  try{
    assert.ok(f.store instanceof SqliteStore);
    const catalog=new CatalogService(f.deps);await catalog.settings(f.context);
    for(let i=0;i<101;i++)f.store.database.prepare('INSERT INTO catalog_proposals VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(),f.identity.store_id,'settings',f.identity.store_id,1,'pending','null',JSON.stringify({stock_policy:'require_stock'}),f.context.user_id);
    const requests=(await catalog.settings(f.context)).requests!;
    assert.equal(requests.items.length,100);assert.equal(requests.has_more,true);assert.ok(requests.items.every(r=>r.state==='unknown'&&r.device_seq===null));
  }finally{await f.close();}
});


test('snapshot com aceitação e política não cria conflito residual; publicação antiga não reduz versão',async()=>{
  const f=await financialFixture('sqlite','b14');
  try{
    assert.ok(f.store instanceof SqliteStore);
    const catalog=new CatalogService(f.deps),id=randomUUID(),resolution=randomUUID();
    await catalog.changeSettings(f.context,id,1,{stock_policy:'require_stock',strict_scope:'local_terminal'});
    const sync=new LocalSyncService({...f.deps,deviceId:f.identity.device_id,unitOfWork:sqliteLocalSyncUnitOfWork(f.store),hashEnvelope:syncEnvelopeHash,validateEnvelope:v=>Value.Check(SyncEnvelope,v),validateReceipt:v=>Value.Check(SyncReceipt,v),random:()=>1});await sync.initialize();
    const base=await f.deps.unitOfWork.run(tx=>tx.business.settings());
    const records:SnapshotRecord[]=[{table:'store_settings',value:{...base,version:2,stock_policy:'require_stock'}},{table:'server_sync_resolutions',value:{id:resolution,operation_id:id,outcome:'accepted'}}];
    const page={page:0,records,checksum:syncHashValue(records)};
    const manifest:SnapshotManifest={id:randomUUID(),...f.identity,kind:'initial',state:'ready',cut_cursor:'1',created_at:f.context.authorized_at,expires_at:f.context.expires_at,schema_version:19,protocol_version:1,event_version:2,device_received_seq:'0',modules:{catalog:1},counts:{store_settings:1,server_sync_resolutions:1},pages:[{page:0,checksum:page.checksum,records:2}],checksum:syncHashValue([page.checksum]),bytes:JSON.stringify(page).length,capture_ms:0};
    const replica=sqliteCoordinatorUnitOfWork(f.store);
    await replica.run(async tx=>{await tx.replica.stage(manifest);await tx.replica.stagePage(manifest.id,page);await tx.replica.install(manifest.id);});
    assert.equal((await catalog.settings(f.context)).requests!.items[0]!.state,'confirmed');
    assert.equal((await f.rows('catalog_proposals'))[0]!.status,'pending');assert.equal((await sync.getStatus(f.context)).conflicts,0);
    await replica.run(tx=>tx.replica.apply({protocol_version:1,event_version:2,retention_floor:'0',has_more:false,next_cursor:'2',items:[{cursor:'2',event_version:2,required:true,operation_id:randomUUID(),type:'settings.updated.v1',source:'web',published_at:f.context.authorized_at,payload:{settings:base},projection:{stock_deltas:[]}}]}));
    assert.equal((await catalog.settings(f.context)).store.version,2);assert.equal((await catalog.settings(f.context)).store.stock_policy,'require_stock');
    // A new proposal is permitted only after the previous outcome has been received.
    await catalog.changeSettings(f.context,randomUUID(),2,{stock_policy:'permissive'});
  }finally{await f.close();}
});


test('duas solicitações simultâneas não acumulam propostas na mesma base',async()=>{
  const f=await financialFixture('sqlite','b14');
  try{
    const catalog=new CatalogService(f.deps);
    const results=await Promise.allSettled([catalog.changeSettings(f.context,randomUUID(),1,{stock_policy:'require_stock',strict_scope:'local_terminal'}),catalog.changeSettings(f.context,randomUUID(),1,{stock_policy:'permissive'})]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    const failure=results.find(r=>r.status==='rejected');assert.ok(failure?.status==='rejected'&&fails('SETTINGS_PROPOSAL_PENDING')(failure.reason));
    assert.equal(await f.count('catalog_proposals'),1);assert.equal(await f.count('operation_outbox'),1);
    assert.equal((await catalog.settings(f.context)).store.version,1);
  }finally{await f.close();}
});
