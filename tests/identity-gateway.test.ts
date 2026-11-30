import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { identityGateway } from '../packages/infrastructure/security/src/identity-gateway.js';
import { ApplicationError } from '../packages/application/src/application-error.js';
import { generateAuthKeys, createAuthCrypto } from '../packages/infrastructure/security/src/crypto.js';
import type { AuthorizedContext } from '../packages/domain/src/authorization.js';

test('gateway renova a concessão com credencial/CSRF e distingue indisponibilidade de rejeição e contrato inválido',async()=>{
  const keys=generateAuthKeys(),crypto=createAuthCrypto(keys.privateKey,keys.fingerprintKey);
  const device={device_id:randomUUID(),store_id:randomUUID(),code:'CX01',device_credential:crypto.token(),grant_public_key:crypto.publicKey()};
  const context:AuthorizedContext={store_id:device.store_id,device_id:device.device_id,user_id:randomUUID(),permissions:['sales.create'],permissions_version:1,authorization_id:randomUUID(),authorization_origin:'online',authorized_at:new Date().toISOString(),expires_at:new Date(Date.now()+3600000).toISOString()};
  const grant=crypto.signGrant({...context,authorization_origin:'offline',expires_at:new Date(Date.now()+7*86400000).toISOString()});
  let mode='ready',grantCalls=0;
  const server=createServer(async(req,res)=>{
    for await(const _chunk of req){ /* Consume the login body without logging credentials. */ }
    if(mode==='disconnected'){req.socket.destroy();return;}
    const send=(status:number,value:unknown)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
    if(req.url?.endsWith('/login')){
      if(mode==='denied'){send(401,{error:{code:'INVALID_CREDENTIALS'}});return;}
      if(mode==='invalid'){res.end('invalid-json');return;}
      res.setHeader('set-cookie',['venprox_access=access; HttpOnly','venprox_refresh=refresh; HttpOnly']);
      send(200,{data:{user:{id:context.user_id,login:'qa',name:'QA',role:'operator',active:true,permissions_version:1,version:1},context,csrf_token:'x'.repeat(32)},meta:{request_id:randomUUID()}});return;
    }
    grantCalls++;
    assert.equal(req.headers['x-device-credential'],device.device_credential);
    assert.equal(req.headers['x-csrf-token'],'x'.repeat(32));
    assert.equal(req.headers.cookie,'venprox_access=access; venprox_refresh=refresh');
    if(mode==='disabled'){send(409,{error:{code:'OFFLINE_DISABLED'}});return;}
    if(mode==='renewal-unavailable'){send(503,{error:{code:'UNAVAILABLE'}});return;}
    send(200,{data:{authorization:grant,expires_at:new Date(Date.now()+7*86400000).toISOString()},meta:{request_id:randomUUID()}});
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  const address=server.address();assert.ok(address&&typeof address==='object');
  const gateway=identityGateway(`http://127.0.0.1:${address.port}`);
  try{
    const ready=await gateway.login('qa','Secret-password!',device,device.device_id);
    assert.equal(ready.authorization,grant);assert.equal(ready.device.offline_enabled,true);
    for(mode of ['disabled','renewal-unavailable']){
      const online=await gateway.login('qa','Secret-password!',device,device.device_id);
      assert.equal(online.context.authorization_origin,'online');assert.equal(online.device.offline_enabled,false);assert.equal(online.authorization,undefined);assert.equal(online.offlineRenewalUnavailable,mode==='renewal-unavailable'?true:undefined);
    }
    for(const [state,code] of [['denied','INVALID_CREDENTIALS'],['invalid','REMOTE_CONTRACT_INVALID'],['disconnected','IDENTITY_SERVER_UNAVAILABLE']]){
      mode=state!;await assert.rejects(gateway.login('qa','Secret-password!',device,device.device_id),e=>e instanceof ApplicationError&&e.code===code);
    }
    assert.equal(grantCalls,3);
  }finally{server.closeAllConnections();await new Promise<void>((done,reject)=>server.close(error=>error?reject(error):done()));}
});
