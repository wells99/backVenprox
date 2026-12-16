import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Value } from 'typebox/value';
import { financialFixture } from './financial-fixture.js';
import { CatalogService } from '../packages/application/src/catalog-service.js';
import { ApplicationError } from '../packages/application/src/application-error.js';
import { businessIpcCommands } from '../packages/contracts/src/catalog-stock.js';
import { validateSyncPayload } from '../packages/infrastructure/security/src/sync-validation.js';
import { SqliteStore } from '../packages/infrastructure/sqlite/src/store.js';
import { readdir } from 'node:fs/promises';
import { sqliteMigrations } from '../migrations/sqlite/registry.js';
import { checksum } from '../packages/infrastructure/persistence/src/shared.js';

test('duração do terminal persiste no SQLite e na outbox; limites e versão são validados',async()=>{
  const f=await financialFixture('sqlite','b14');
  try {
    const service=new CatalogService(f.deps),initial=(await service.settings(f.context)).terminal!;
    assert.equal(initial.session_hours,24);
    const saved=await service.changeTerminalSettings(f.context,randomUUID(),initial.version,false,1);
    assert.equal((await service.settings(f.context)).terminal!.session_hours,1);
    const pending=await f.rows('operation_outbox');assert.equal(pending.length,1);
    assert.equal(validateSyncPayload('terminal.settings.updated.v1',1,JSON.parse(String(pending[0]!.payload))),true);
    for(const hours of [0,25,1.5]){
      await assert.rejects(service.changeTerminalSettings(f.context,randomUUID(),saved.version,false,hours),
        (error:unknown)=>error instanceof ApplicationError&&error.code==='INVALID_SESSION_DURATION');
      assert.equal(Value.Check(businessIpcCommands,{type:'settings.changeTerminal',request_id:randomUUID(),intention_id:randomUUID(),expected_version:saved.version,automatic_printing:false,session_hours:hours}),false);
    }
    await assert.rejects(service.changeTerminalSettings(f.context,randomUUID(),initial.version,false,8),
      (error:unknown)=>error instanceof ApplicationError&&error.code==='VERSION_CONFLICT');
    assert.equal((await service.settings(f.context)).terminal!.session_hours,1);
    await f.store.migrate();
    assert.equal((await service.settings(f.context)).terminal!.session_hours,1);
    assert.equal((await f.rows('operation_outbox')).length,1);
  } finally {await f.close();}
});

test('atualização SQLite 17 → 20 preserva identidade, migra o padrão e cria cópia anterior',async()=>{
  const f=await financialFixture('sqlite','b14',17);
  try {
    assert.ok(f.store instanceof SqliteStore);
    f.store.database.prepare('INSERT INTO terminal_settings(store_id,device_id) VALUES(?,?)').run(f.identity.store_id,f.identity.device_id);
    const before=await f.rows('terminal_settings');
    await f.store.migrate();
    assert.equal(f.store.status().schema_version,20);f.store.validateIdentity();
    const after=await f.rows('terminal_settings');
    assert.deepEqual(after.map(({session_hours,version,...row})=>{assert.equal(session_hours,24);assert.equal(version,2);return {...row,version:1};}),before);
    assert.ok((await readdir(f.directory)).some(name=>name.startsWith('terminal.db.before-migration-')));
    assert.equal(f.store.database.pragma('integrity_check',{simple:true}),'ok');
  } finally {await f.close();}
});

test('migração local 19 → 20 distingue padrão intacto, escolhas explícitas e histórico ambíguo, sem tocar fila',async()=>{
  const f=await financialFixture('sqlite','b14',19);
  try{
    assert.ok(f.store instanceof SqliteStore);
    const db=f.store.database;
    const cases=[
      {id:f.identity.device_id,hours:1,version:1,expected:24,expectedVersion:2},
      {id:randomUUID(),hours:1,version:2,expected:1,expectedVersion:2},
      {id:randomUUID(),hours:6,version:2,expected:6,expectedVersion:2},
      {id:randomUUID(),hours:1,version:1,expected:1,expectedVersion:1},
    ];
    for(const c of cases)db.prepare('INSERT INTO terminal_settings(store_id,device_id,version,session_hours) VALUES(?,?,?,?)').run(f.identity.store_id,c.id,c.version,c.hours);
    // Even a version-1 row with historical edits is not safe to auto-upgrade.
    const edited=cases[3]!;
    db.prepare('INSERT INTO device_sequences(store_id,device_id,sequence_value) VALUES(?,?,1)').run(f.identity.store_id,edited.id);
    db.prepare("INSERT INTO operation_outbox(operation_id,store_id,device_id,device_seq,occurred_at,event_type,payload) VALUES(?,?,?,?,?,'terminal.settings.updated.v1',?)").run(randomUUID(),f.identity.store_id,edited.id,1,f.context.authorized_at,JSON.stringify({settings:{session_hours:1}}));
    const original=await f.rows('operation_outbox');
    const history=await f.rows('schema_migrations');
    await f.store.migrate();
    for(const c of cases)assert.deepEqual(db.prepare('SELECT session_hours,version FROM terminal_settings WHERE device_id=?').get(c.id),{session_hours:c.expected,version:c.expectedVersion});
    assert.deepEqual(await f.rows('operation_outbox'),original);
    assert.deepEqual((await f.rows('schema_migrations')).slice(0,19),history);
    assert.equal((await f.rows('schema_migrations'))[19]!.checksum,checksum(sqliteMigrations[19]!));
    const migrated=await f.rows('terminal_settings');await f.store.migrate();
    assert.deepEqual(await f.rows('terminal_settings'),migrated);
    f.store.validateIdentity();
    assert.equal(db.pragma('integrity_check',{simple:true}),'ok');
  }finally{await f.close();}
});

test('interrupção da migração de duração reverte valores e permite tentar novamente',async()=>{
  const f=await financialFixture('sqlite','b14',19);
  try{
    assert.ok(f.store instanceof SqliteStore);
    f.store.database.prepare('INSERT INTO terminal_settings(store_id,device_id) VALUES(?,?)').run(f.identity.store_id,f.identity.device_id);
    const before=await f.rows('terminal_settings');
    await assert.rejects(f.store.migrate(undefined,(version)=>{if(version===20)throw new Error('Interrupção simulada');}));
    assert.deepEqual(await f.rows('terminal_settings'),before);
    await f.store.migrate();
    assert.equal((await f.rows('terminal_settings'))[0]!.session_hours,24);
  }finally{await f.close();}
});
