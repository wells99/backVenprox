import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {readFile,writeFile,readdir} from 'node:fs/promises';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import Database from 'better-sqlite3';
import {financialFixture,fails} from './financial-fixture.js';
import {SqliteStore} from '../packages/infrastructure/sqlite/src/store.js';
import {exportPortableBackup,stagePortableBackup} from '../packages/infrastructure/sqlite/src/portable-recovery.js';
import {readPortableBackup,writePortableBackup} from '../packages/infrastructure/security/src/portable-backup-format.js';

const password='Recovery-Only-Test-234!';
const protector=(owner:string)=>({protect:async(value:string)=>owner+':'+Buffer.from(value).toString('base64'),unprotect:async(value:string)=>{if(!value.startsWith(owner+':'))throw Error('FOREIGN_WINDOWS_PROFILE');return Buffer.from(value.slice(owner.length+1),'base64').toString();}});

test('arquivo portátil único: WAL, senha, integridade, corte e reproteção sem o perfil/chave de origem',{timeout:30000},async()=>{
  const f=await financialFixture('sqlite','b18');assert.ok(f.store instanceof SqliteStore);
  try{
    const source=protector('source-user'),target=protector('target-user');
    const device={store_id:f.identity.store_id,device_id:f.identity.device_id,code:'CX01',device_credential:'a'.repeat(43),grant_public_key:'public-test-key',session:{cookies:'MUST_NOT_BE_TRANSPORTED',csrf:'secret'}};
    f.store.database.prepare('INSERT INTO auth_local_device VALUES(1,?,?,?)').run(f.identity.store_id,f.identity.device_id,await source.protect(JSON.stringify(device)));
    const offline={...f.context,authorization_origin:'offline' as const,authorization_id:randomUUID()};
    const authorization=Buffer.from(JSON.stringify(offline)).toString('base64url')+'.test-signature';
    f.store.database.prepare('INSERT INTO sync_origin_proofs VALUES(?,?)').run(offline.authorization_id,await source.protect(authorization));
    await f.cash.open(offline,randomUUID(),{opening_cents:12345,business_date:'2026-11-25',time_zone:'America/Sao_Paulo'});
    const file=join(f.directory,'saved.venproxbackup');
    const info=await exportPortableBackup({store:f.store,file,password,origin:'https://venprox.example',protector:source});
    assert.equal(info.summary.pending,1);assert.equal(info.summary.totals.cash_cents,'12345');
    const bytes=await readFile(file);assert.equal(bytes.subarray(0,8).toString(),'VPXBK001');assert.equal(bytes.includes(Buffer.from('SQLite format 3')),false);
    const payload=await readPortableBackup(file,password);assert.equal('session'in payload.secrets.device,false);
    const current=await f.cash.current(f.context);assert.ok(current.session);
    await f.cash.register(f.context,randomUUID(),'supply',{session_id:current.session.id,amount_cents:50,reason:'Depois do corte'});
    const state=await stagePortableBackup({file,password,root:join(f.directory,'target'),protector:()=>target});
    const restored=new Database(state.path,{readonly:true});
    try{
      assert.equal(restored.pragma('integrity_check',{simple:true}),'ok');
      assert.equal((restored.prepare('SELECT COUNT(*) AS n FROM operation_outbox').get() as {n:number}).n,1);
      assert.equal((restored.prepare('SELECT SUM(amount_cents) AS n FROM cash_movements').get() as {n:number}).n,12345);
      const row=restored.prepare('SELECT ciphertext FROM auth_local_device').get() as {ciphertext:string};
      await assert.rejects(source.unprotect(row.ciphertext));
      assert.equal(JSON.parse(await target.unprotect(row.ciphertext)).device_credential,device.device_credential);
      const proof=restored.prepare('SELECT ciphertext FROM sync_origin_proofs WHERE authorization_id=?').get(offline.authorization_id) as {ciphertext:string};
      assert.equal(await target.unprotect(proof.ciphertext),authorization);
    }finally{restored.close();}
    const held=SqliteStore.open(state.path,f.identity);try{await assert.rejects(held.unitOfWork().run(tx=>tx.sequences.next(f.identity.device_id)),fails('RECOVERY_RECONCILIATION_REQUIRED'));}finally{await held.close();}
    assert.equal((f.store.database.prepare('SELECT COUNT(*) AS n FROM operation_outbox').get() as {n:number}).n,2);
    await assert.rejects(readPortableBackup(file,'Wrong-password-234!'),fails('BACKUP_AUTHENTICATION_FAILED'));
    await assert.rejects(stagePortableBackup({file,password,root:join(f.directory,'wrong-store'),protector:()=>target,expectedStore:randomUUID()}),fails('RECOVERY_STORE_MISMATCH'));
    await assert.rejects(stagePortableBackup({file,password,root:join(f.directory,'wrong-origin'),protector:()=>target,expectedOrigin:'https://other.example'}),fails('RECOVERY_ORIGIN_MISMATCH'));
    await assert.rejects(writePortableBackup(file,'short',payload),fails('BACKUP_PASSWORD_INVALID'));assert.deepEqual(await readFile(file),bytes);
    const originalOpen=fs.open;
    try{
      fs.open=async(...args:Parameters<typeof fs.open>)=>{
        const handle=await originalOpen(...args);
        if(String(args[0]).startsWith(file+'.')&&String(args[0]).endsWith('.partial')){
          const originalWrite=handle.writeFile.bind(handle);
          handle.writeFile=async()=>{await originalWrite(Buffer.from('PARTIAL-QA-WRITE'));throw Object.assign(new Error('Simulated full disk during backup write'),{code:'ENOSPC'});};
        }
        return handle;
      };
      syncBuiltinESMExports();
      await assert.rejects(writePortableBackup(file,password,payload),(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOSPC');
    }finally{fs.open=originalOpen;syncBuiltinESMExports();}
    assert.deepEqual(await readFile(file),bytes,'a partial/full-disk failure preserves the previous valid file');
    const tampered=Buffer.from(bytes);tampered[tampered.length-1]=tampered[tampered.length-1]!^1;await writeFile(join(f.directory,'bad.venproxbackup'),tampered);
    await assert.rejects(readPortableBackup(join(f.directory,'bad.venproxbackup'),password),fails('BACKUP_AUTHENTICATION_FAILED'));
    await writeFile(join(f.directory,'truncated.venproxbackup'),bytes.subarray(0,30));
    await assert.rejects(readPortableBackup(join(f.directory,'truncated.venproxbackup'),password));
    assert.equal((await readdir(f.directory)).some(name=>name.endsWith('.partial')),false);
  }finally{await f.close();}
});
