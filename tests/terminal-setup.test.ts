import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { randomUUID } from 'node:crypto';
import { provisionTerminal, validateTerminalSetup, decodeInstallationCode, provisionFromCode } from '../packages/infrastructure/native/src/terminal-setup.js';
import { SqliteStore } from '../packages/infrastructure/sqlite/src/store.js';

test('primeiro uso: valida origem e não aceita caminho, comando ou campos extras', () => {
  const userInfo=new URL('https://example.com');userInfo.username='fixture-user';userInfo.password='fixture-password';
  for (const origin of ['http://evil.example',userInfo.href,'https://example.com/path','file:///tmp/test','https://example.com\nLOCAL_SYNC_ENABLED=false']) assert.throws(() => validateTerminalSetup({origin,storeId:randomUUID()}));
  assert.throws(() => validateTerminalSetup({origin:'https://example.com',storeId:randomUUID(),path:'C:/other'}));
});

test('provisiona terminal real, retoma falha com mesma identidade, sync ativa e configuração preservada', async () => {
  const base = await mkdtemp(join(tmpdir(),'venprox-setup-'));
  const input = {origin:'https://example.com',storeId:randomUUID()}, options = {base,node:process.execPath,maintenance:resolve('dist/apps/maintenance/src/main.js')};
  try {
    await assert.rejects(provisionTerminal({...options,node:join(base,'missing.exe')},input));
    const before = JSON.parse(await readFile(join(base,'config/setup.pending.json'),'utf8')) as {deviceId:string};
    await assert.rejects(provisionTerminal(options,{...input,storeId:randomUUID()}));
    assert.equal((await provisionTerminal(options,input)).automaticSync,true);
    const text = await readFile(join(base,'config/local.env'),'utf8'), env = parseEnv(text);
    assert.equal(env.DEVICE_ID,before.deviceId); assert.equal(env.LOCAL_SYNC_ENABLED,'true');
    assert.equal(env.AUTH_API_ORIGIN,input.origin);
    assert.ok(!/MYSQL_|PASSWORD|INVITATION/.test(text));
    assert.equal((await readFile(env.RECOVERY_KEY_FILE!,'utf8')).length,64);
    const store = SqliteStore.open(env.LOCAL_DATABASE_PATH!,{store_id:env.STORE_ID!,device_id:env.DEVICE_ID!});
    try {store.assertReady();} finally {await store.close();}
    await assert.rejects(provisionTerminal(options,input));
    assert.equal(await readFile(join(base,'config/local.env'),'utf8'),text);
  } finally { await rm(base,{recursive:true,force:true}); }
});


test('código de instalação inclui somente central, loja e token; valida versão, destino e campos extras',()=>{
  const value={v:1,origin:'https://central.example',storeId:randomUUID(),token:'T'.repeat(43)};
  const encode=(data:object)=>({code:'VPX1.'+Buffer.from(JSON.stringify(data)).toString('base64url')});
  assert.equal(decodeInstallationCode(encode(value)).storeId,value.storeId);
  for(const change of [{v:2},{origin:'http://external.example'},{origin:'https://central.example/path'},{token:'short'},{path:'C:/other'},{kind:'admin'}])assert.throws(()=>decodeInstallationCode(encode({...value,...change})));
  assert.throws(()=>decodeInstallationCode({...encode(value),path:'C:/other'}));
});


test('ativação retoma resposta perdida e preparação 202 com a mesma identidade',async()=>{
  const base=await mkdtemp(join(tmpdir(),'venprox-poll-')),storeId=randomUUID(),identities=new Set<string>();let calls=0;
  const server=createServer(async(request,response)=>{
    let text='';for await(const chunk of request)text+=chunk;
    const body=JSON.parse(text) as {installation_id:string};identities.add(body.installation_id);calls++;
    assert.equal(request.headers['x-venprox-setup-protocol'],'2');
    if(calls===1){request.socket.destroy();return;}
    response.setHeader('content-type','application/json');
    if(calls===2){response.statusCode=202;response.end(JSON.stringify({preparing:true,origin,storeId}));return;}
    response.end(JSON.stringify({ok:true,origin,storeId}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert.ok(address&&typeof address==='object');const origin='http://127.0.0.1:'+address.port;
  const code='VPX1.'+Buffer.from(JSON.stringify({v:1,origin,storeId,token:'T'.repeat(43)})).toString('base64url');
  try{const result=await provisionFromCode({base,node:process.execPath,maintenance:resolve('dist/apps/maintenance/src/main.js')},{code});assert.equal(result.configured,true);assert.equal(calls,3);assert.equal(identities.size,1);const config=parseEnv(await readFile(join(base,'config/local.env'),'utf8'));assert.equal(config.AUTH_API_ORIGIN,origin);assert.ok(identities.has(config.DEVICE_ID!));}
  finally{await new Promise<void>(done=>server.close(()=>done()));assert.ok(base.startsWith(tmpdir())&&base.includes('venprox-poll-'));await rm(base,{recursive:true,force:true});}
});
