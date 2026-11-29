import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectRuntimeGrants, assertRestrictedSql } from '../packages/infrastructure/mysql/src/runtime-grants.js';
import { createConnection } from 'mysql2/promise';
import { randomBytes } from 'node:crypto';
test('runtime só aceita DML completo na base da loja e nenhum privilégio adicional/role', () => {
  const grant="GRANT SELECT, INSERT, UPDATE, DELETE ON `dev`.* TO 'runtime'@'%'";
  assert.equal(inspectRuntimeGrants(["GRANT USAGE ON *.* TO 'runtime'@'%'",grant],'dev').runtime_sql_account_ready,true);
  for(const other of [grant.replace('SELECT,','CREATE, SELECT,'),grant.replace('`dev`.*','*.*'),grant+' WITH GRANT OPTION',grant.replace('UPDATE, ',''),"GRANT `admin_role` TO 'runtime'@'%'"])assert.equal(inspectRuntimeGrants([other],'dev').runtime_sql_account_ready,false);
  assert.equal(inspectRuntimeGrants([grant,"GRANT SELECT ON `other`.* TO 'runtime'@'%'"],'dev').runtime_sql_account_ready,false);
  assert.equal(inspectRuntimeGrants([],'dev').runtime_sql_account_ready,false);
});

test('MySQL real: runtime restrito passa e DDL é negado; privilégio adicional bloqueia boot', {skip:!process.env.MYSQL_ROOT_PASSWORD}, async () => {
  assert.equal(process.env.MYSQL_HOST,'127.0.0.1');assert.equal(process.env.MYSQL_PORT,'3308');
  const suffix=randomBytes(6).toString('hex'),database='venprox_rt_test_'+suffix,user='venprox_rt_'+suffix,password=randomBytes(24).toString('hex');
  const admin=await createConnection({host:'127.0.0.1',port:3308,user:'root',password:process.env.MYSQL_ROOT_PASSWORD!});
  try {
    await admin.query(`CREATE DATABASE ${database}`);await admin.query(`CREATE USER '${user}'@'%' IDENTIFIED BY ?`,[password]);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${database}.* TO '${user}'@'%'`);
    const options={host:'127.0.0.1',port:3308,database,user,password};await assertRestrictedSql(options);
    const runtime=await createConnection(options);
    try {await assert.rejects(runtime.query('CREATE TABLE forbidden_table (id INT)'),(error:unknown)=>(error as {code:string}).code==='ER_TABLEACCESS_DENIED_ERROR');}finally{await runtime.end();}
    await admin.query(`GRANT CREATE ON ${database}.* TO '${user}'@'%'`);await assert.rejects(assertRestrictedSql(options));
  } finally {await admin.query(`DROP USER IF EXISTS '${user}'@'%'`);await admin.query(`DROP DATABASE IF EXISTS ${database}`);await admin.end();}
});
