import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {waitForLocalService,stopLocalService,localStartupTimeoutMs} from '../packages/infrastructure/native/src/local-service-lifecycle.js';
async function childFixture(program:string){const directory=await mkdtemp(join(tmpdir(),'venprox-lifecycle-')),file=join(directory,'child.cjs');await writeFile(file,program);const child=fork(file,[],{execArgv:[],windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});return {child,async close(){if(child.exitCode===null&&!child.signalCode){const exited=once(child,'exit');child.kill();await exited;}await rm(directory,{recursive:true,force:true});}};}
test('startup reports the actual database lock failure immediately instead of a generic timeout',async()=>{const f=await childFixture("process.send({type:'startup.failed',code:'DATABASE_BUSY'},()=>process.disconnect());");try{await assert.rejects(waitForLocalService(f.child,1000),e=>e instanceof Error&&e.message==='DATABASE_BUSY');}finally{await f.close();}});
test('startup detects a child exit and ignores unrelated IPC until ready',async()=>{const first=await childFixture('process.exit(1)');try{await assert.rejects(waitForLocalService(first.child,1000),/LOCAL_SERVICE_EXITED_BEFORE_READY/);}finally{await first.close();}const second=await childFixture("process.send({type:'telemetry'});setTimeout(()=>process.send({type:'ready'}),50);process.on('message',()=>process.disconnect());");try{await waitForLocalService(second.child,1000);await stopLocalService(second.child,1000);assert.equal(second.child.exitCode,0);assert.equal(localStartupTimeoutMs,120000);}finally{await second.close();}});
test('bounded startup failure and shutdown await a delayed service cleanup',async()=>{const f=await childFixture("let closing=false;const stop=()=>{if(closing)return;closing=true;setTimeout(()=>{if(process.connected)process.disconnect()},60)};process.on('message',stop);process.on('disconnect',stop);");try{await assert.rejects(waitForLocalService(f.child,30),/LOCAL_SERVICE_STARTUP_TIMEOUT/);await stopLocalService(f.child,1000);assert.equal(f.child.exitCode,0);}finally{await f.close();}});
