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

test('duração do terminal persiste no SQLite e na outbox; limites e versão são validados',async()=>{
  const f=await financialFixture('sqlite','b14');
  try {
    const service=new CatalogService(f.deps),initial=(await service.settings(f.context)).terminal!;
    assert.equal(initial.session_hours,1);
    const saved=await service.changeTerminalSettings(f.context,randomUUID(),initial.version,false,24);
    assert.equal((await service.settings(f.context)).terminal!.session_hours,24);
    const pending=await f.rows('operation_outbox');assert.equal(pending.length,1);
    assert.equal(validateSyncPayload('terminal.settings.updated.v1',1,JSON.parse(String(pending[0]!.payload))),true);
    for(const hours of [0,25,1.5]){
      await assert.rejects(service.changeTerminalSettings(f.context,randomUUID(),saved.version,false,hours),
        (error:unknown)=>error instanceof ApplicationError&&error.code==='INVALID_SESSION_DURATION');
      assert.equal(Value.Check(businessIpcCommands,{type:'settings.changeTerminal',request_id:randomUUID(),intention_id:randomUUID(),expected_version:saved.version,automatic_printing:false,session_hours:hours}),false);
    }
    await assert.rejects(service.changeTerminalSettings(f.context,randomUUID(),initial.version,false,8),
      (error:unknown)=>error instanceof ApplicationError&&error.code==='VERSION_CONFLICT');
    assert.equal((await service.settings(f.context)).terminal!.session_hours,24);
    assert.equal((await f.rows('operation_outbox')).length,1);
  } finally {await f.close();}
});

test('atualização SQLite 17 → 19 preserva a identidade e os dados e cria cópia anterior',async()=>{
  const f=await financialFixture('sqlite','b14',17);
  try {
    assert.ok(f.store instanceof SqliteStore);
    f.store.database.prepare('INSERT INTO terminal_settings(store_id,device_id) VALUES(?,?)').run(f.identity.store_id,f.identity.device_id);
    const before=await f.rows('terminal_settings');
    await f.store.migrate();
    assert.equal(f.store.status().schema_version,19);f.store.validateIdentity();
    const after=await f.rows('terminal_settings');
    assert.deepEqual(after.map(({session_hours,...row})=>{assert.equal(session_hours,1);return row;}),before);
    assert.ok((await readdir(f.directory)).some(name=>name.startsWith('terminal.db.before-migration-')));
    assert.equal(f.store.database.pragma('integrity_check',{simple:true}),'ok');
  } finally {await f.close();}
});
