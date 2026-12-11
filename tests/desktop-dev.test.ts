import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp,writeFile,rm,mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve,dirname,basename } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { SqliteStore } from '../packages/infrastructure/sqlite/src/store.js';

test('desktop:dev abre Electron sem pacote e encerra liberando o banco isolado',{skip:process.platform!=='win32',timeout:30000},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'venprox-dev-launcher-')),path=join(directory,'terminal.db'),config=join(directory,'Venprox/config/local.env'),identity={store_id:randomUUID(),device_id:randomUUID()};
  const store=SqliteStore.open(path,identity,true);try{await store.migrate();await store.provisionIdentity();}finally{await store.close();}
  await mkdir(dirname(config),{recursive:true});
  await writeFile(config,`STORE_ID=${identity.store_id}\nDEVICE_ID=${identity.device_id}\nLOCAL_DATABASE_PATH=${path.replaceAll('\\','/')}\nLOCAL_SYNC_ENABLED=false\n`);
  const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>! /^(MYSQL_|AUTH_|LOCAL_|VENPROX_|ELECTRON_)/.test(key)));
  const child=spawn(process.execPath,[resolve('scripts/dev-desktop.mjs')],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],env:{...clean,LOCALAPPDATA:directory,VENPROX_QA_HIDDEN:'true',VENPROX_UI_DATA_DIRECTORY:join(directory,'interface')}}),exited=once(child,'exit');
  try{
    const until=Date.now()+20000;while(!existsSync(path+'.owner.lock')&&Date.now()<until&&child.exitCode===null)await new Promise(done=>setTimeout(done,25));
    assert.ok(existsSync(path+'.owner.lock'));child.disconnect();const [code]=await exited;assert.equal(code,0);assert.equal(existsSync(path+'.owner.lock'),false);
  }finally{
    if(child.exitCode===null&&!child.signalCode){child.kill();await exited;}
    assert.equal(dirname(directory),tmpdir());assert.ok(basename(directory).startsWith('venprox-dev-launcher-'));await rm(directory,{recursive:true,force:true});
  }
});
