import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'mysql2/promise';
import { financialFixture } from './financial-fixture.js';

test('MySQL 17 → 20: cópia de caixa e retomada após interrupção de DDL', {skip:!process.env.MYSQL_PASSWORD,timeout:90000},async()=>{
  const f=await financialFixture('mysql','b14_ui_fix',17);
  try{
    const connection=await createConnection(f.options),session=randomUUID();
    try{
      await connection.query('INSERT INTO cash_sessions VALUES(?,?,?,?,?,?,?,?,?,?,?)',[session,f.identity.store_id,f.identity.device_id,f.context.user_id,'2026-11-25T12:00:00.000Z','2026-11-25','UTC',123,'open',1,f.identity.device_id]);
      await connection.query('INSERT INTO cash_movements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',[randomUUID(),f.identity.store_id,session,f.identity.device_id,f.context.user_id,randomUUID(),session,session,'opening','cash',123,'Abertura anterior','2026-11-25T12:00:00.000Z']);
    }finally{await connection.end();}
    const before=await f.rows('cash_movements');
    let interrupted=false;
    await assert.rejects(f.store.migrate(undefined,(version,step)=>{if(version===19&&step===3){interrupted=true;throw new Error('Simulated restart after table rename');}}));
    assert.ok(interrupted);await f.store.migrate();
    assert.deepEqual(await f.rows('cash_movements'),before);assert.equal((await f.store.status()).schema_version,20);
    assert.equal((await f.cash.current(f.context)).session!.expected_by_method.cash,123);
  }finally{await f.close();}
});
