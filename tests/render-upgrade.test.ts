import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { fork,type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { resolve,join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'mysql2/promise';
import { financialFixture } from './financial-fixture.js';
import { provisionAuth } from '../packages/infrastructure/mysql/src/auth-provision.js';
import { generateAuthKeys,createAuthCrypto } from '../packages/infrastructure/security/src/crypto.js';
import { MysqlStore } from '../packages/infrastructure/mysql/src/store.js';

async function port(){const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const p=(server.address() as {port:number}).port;await new Promise<void>((done,reject)=>server.close(e=>e?reject(e):done()));return p;}

test('Render real: start antigo falha em schema 17; start padrão migra MySQL, preserva dados e serve Fiado', {skip:!process.env.MYSQL_PASSWORD,timeout:120000},async()=>{
  const f=await financialFixture('mysql','b14_ui_fix',17),keys=generateAuthKeys(),crypto=createAuthCrypto(keys.privateKey,keys.fingerprintKey),password='Render-fiado-test-only-2026!',customer=randomUUID(),user=randomUUID(),session=randomUUID();
  let child:ChildProcess|undefined;
  try{
    const store=f.store;assert.ok(store instanceof MysqlStore);
    await provisionAuth(f.options,f.identity.store_id,crypto.digest(crypto.token()),'2026-12-01T00:00:00.000Z',604800);
    const connection=await createConnection(f.options);
    try{
      await connection.query('UPDATE auth_installation SET activated_at=?,store_name=? WHERE store_id=?',['2026-11-25T12:00:00.000Z','Loja existente',f.identity.store_id]);
      await connection.query('INSERT INTO auth_users VALUES(?,?,?,?,?,?,1,1,1)',[user,f.identity.store_id,'owner','Administrador existente',await crypto.hashPassword(password),'admin']);
      await connection.query("INSERT INTO customers VALUES(?,?,?,?,?,?,1,1,'confirmed')",[customer,f.identity.store_id,'Cliente preservado','cliente preservado','11999999999',null]);
      await connection.query('INSERT INTO cash_sessions VALUES(?,?,?,?,?,?,?,?,?,?,?)',[session,f.identity.store_id,f.identity.device_id,user,'2026-11-25T12:00:00.000Z','2026-11-25','UTC',123,'open',1,f.identity.device_id]);
      await connection.query('INSERT INTO cash_movements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',[randomUUID(),f.identity.store_id,session,f.identity.device_id,user,randomUUID(),session,session,'opening','cash',123,'Abertura anterior','2026-11-25T12:00:00.000Z']);
    }finally{await connection.end();}
    const tables=['instance_identity','auth_installation','auth_users','auth_roles','customers','cash_sessions','cash_movements'];
    const before=await Promise.all(tables.map(table=>f.rows(table)));
    const wrong=await MysqlStore.connect(f.options,{store_id:randomUUID()});
    try{await assert.rejects(wrong.prepareExisting(true),e=>Boolean(e&&typeof e==='object'&&'code' in e&&e.code==='IDENTITY_MISMATCH'));}finally{await wrong.close();}
    assert.equal(Number((await f.rows('schema_migrations')).at(-1)!.version),17);
    const root=process.env.VENPROX_RENDER_PACKAGE_DIRECTORY??process.cwd();
    const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>! /^(MYSQL_|AUTH_|LOCAL_|VENPROX_|API_|WEB_|REQUIRE_)/.test(key)));
    const base={...clean,NODE_ENV:'production',LOG_LEVEL:'info',RENDER:'true',API_HOST:'127.0.0.1',MYSQL_HOST:'127.0.0.1',MYSQL_PORT:'3308',MYSQL_DATABASE:String(f.options.database),MYSQL_USER:String(f.options.user),MYSQL_PASSWORD:process.env.MYSQL_PASSWORD!,STORE_ID:f.identity.store_id,AUTH_ENABLED:'true',REQUIRE_RESTRICTED_SQL:'false',AUTH_ORIGIN:'https://venprox-test.example',AUTH_SIGNING_KEY_PEM:keys.privateKey,AUTH_FINGERPRINT_KEY:keys.fingerprintKey,WEB_DIST_DIR:'../front-Venprox/dist'};
    const launch=async(extra:NodeJS.ProcessEnv={})=>{
      const apiPort=await port(),proc=fork(resolve(root,'dist/apps/api/src/main.js'),[],{cwd:root,execArgv:['--use-system-ca'],env:{...base,PORT:String(apiPort),...extra},stdio:['ignore','pipe','pipe','ipc']});let output='';
      proc.stdout?.on('data',(b:Buffer)=>{output+=b.toString();});proc.stderr?.on('data',(b:Buffer)=>{output+=b.toString();});return {proc,output:()=>output};
    };
    const disabled=await launch({MYSQL_AUTO_MIGRATE:'false'});child=disabled.proc;
    assert.equal((await once(child,'exit',{signal:AbortSignal.timeout(20000)}))[0],1);
    assert.match(disabled.output(),/SCHEMA_INCOMPATIBLE/);
    const running=await launch();child=running.proc;
    const ready=await Promise.race([once(child,'message',{signal:AbortSignal.timeout(45000)}),once(child,'exit').then(()=>{throw new Error('API_BOOT_FAILED: '+running.output());})]);
    const address=(ready[0] as {address:string}).address;
    assert.equal((await fetch(address+'/health')).status,200);assert.equal((await fetch(address+'/')).status,200);
    assert.match(running.output(),/database_ready/);assert.match(running.output(),/"schema_version":20/);
    assert.deepEqual(await Promise.all(tables.map(table=>f.rows(table))),before);
    const auth=await fetch(address+'/api/v1/auth/login',{method:'POST',headers:{origin:base.AUTH_ORIGIN,'content-type':'application/json'},body:JSON.stringify({login:'owner',password})});
    assert.equal(auth.status,200);const cookie=auth.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
    const history=await fetch(address+'/api/v1/customers/'+customer+'/credit',{headers:{cookie}});assert.equal(history.status,200);
    const data=await history.json() as {data:{customer:{name:string};balance_cents:number}};assert.equal(data.data.customer.name,'Cliente preservado');assert.equal(data.data.balance_cents,0);
    assert.equal(running.output().includes(password),false);assert.equal(running.output().includes(keys.privateKey),false);assert.equal(running.output().includes(keys.fingerprintKey),false);
    const stopped=once(child,'exit',{signal:AbortSignal.timeout(15000)});child.disconnect();assert.equal((await stopped)[0],0);child=undefined;
    const migrations=await f.rows('schema_migrations');await store.prepareExisting(true);assert.deepEqual(await f.rows('schema_migrations'),migrations);
    const backup=join(f.directory,'after-upgrade.json');await f.store.backup(backup);
    const envelope=JSON.parse(await readFile(backup,'utf8')) as {data:string};const snapshot=JSON.parse(envelope.data) as {tables:Record<string,unknown>;schema_version:number};
    assert.equal(snapshot.schema_version,20);assert.ok('credit_entries' in snapshot.tables);assert.equal('cash_movements_credit_upgrade' in snapshot.tables,false);
  }finally{if(child?.exitCode===null){child.kill();await once(child,'exit');}await f.close();}
});
