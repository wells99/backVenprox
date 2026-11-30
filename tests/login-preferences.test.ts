import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { LoginPreferences, apiWarmup } from '../packages/infrastructure/native/src/login-preferences.js';
import { windowsSecretProtector } from '../packages/infrastructure/native/src/dpapi.js';
import { nativeLoginCommands } from '../packages/contracts/src/native-login.js';
import { Value } from 'typebox/value';

test('lembrar credenciais: DPAPI real, reinício, escopo e remoção sem texto aberto',{skip:process.platform!=='win32'},async()=>{
 const directory=await mkdtemp(join(tmpdir(),'venprox-remember-'));
 try{
  const file=join(directory,'remembered.bin'),protector=windowsSecretProtector('qa-store-device-origin');
  const preferences=new LoginPreferences(file,protector);
  assert.deepEqual(await preferences.get(),{remember:false});
  const value={login:'qa.operator',password:'  Last-successful-secret!  '};await preferences.save(value);
  const encrypted=await readFile(file,'utf8');assert.equal(encrypted.includes(value.password),false);assert.equal(encrypted.includes(value.login),false);
  assert.deepEqual(await new LoginPreferences(file,protector).get(),{remember:true,...value});
  await preferences.save({...value,password:'Updated-successful-secret!'});
  assert.equal((await preferences.get() as {password:string}).password,'Updated-successful-secret!');
  assert.deepEqual(await new LoginPreferences(file,windowsSecretProtector('other-installation')).get(),{remember:false});
  await preferences.save(null);assert.deepEqual(await preferences.get(),{remember:false});await assert.rejects(readFile(file),{code:'ENOENT'});
 }finally{assert.equal(await realpath(dirname(directory)),await realpath(tmpdir()));assert.ok(basename(directory).startsWith('venprox-remember-'));await rm(directory,{recursive:true,force:true});}
});
test('aquecimento usa somente health da origem configurada, sem cookies, deduplicado e sem espera',async()=>{
 let calls=0,release!:(response:Response)=>void;
 const warmup=apiWarmup('https://identity.example.test',(async(url,options)=>{calls++;assert.equal(String(url),'https://identity.example.test/health');assert.equal(options?.credentials,'omit');return new Promise<Response>(done=>{release=done})}) as typeof fetch);
 assert.equal(warmup(),undefined);warmup();assert.equal(calls,1);release(new Response('{}'));await new Promise(done=>setTimeout(done,0));warmup();assert.equal(calls,1);
 let invalidRequests=0;
 for(const origin of ['http://remote.example.test','file:///etc/passwd','https://identity.example.test/path'])apiWarmup(origin,(async()=>{invalidRequests++;return new Response('{}')}) as typeof fetch)();
 assert.equal(invalidRequests,0);
 const command={type:'auth.saveRemembered',request_id:'test',remember:true,login:'qa',password:'secret'};
 assert.equal(Value.Check(nativeLoginCommands,command),true);
 assert.equal(Value.Check(nativeLoginCommands,{...command,path:'arbitrary'}),false);
 assert.equal(Value.Check(nativeLoginCommands,{...command,remember:false}),false);
 assert.equal(Value.Check(nativeLoginCommands,{type:'auth.warmup',request_id:'test',url:'https://other.test'}),false);
});
