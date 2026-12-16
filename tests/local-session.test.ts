import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { LocalAuthService, type LocalGrant, type PairedDevice, type LocalIdentityCache } from '../packages/application/src/local-auth.js';
import type { AuthorizedContext } from '../packages/domain/src/authorization.js';
import { ApplicationError } from '../packages/application/src/application-error.js';

const fails=(code:string)=>(e:unknown)=>e instanceof ApplicationError&&e.code===code;
function fixture(grantHours=168){
  let now=Date.parse('2026-12-12T12:00:00Z'),hours:number|undefined,requested:number|undefined,denied=false;
  const start=now,identity={store_id:randomUUID(),device_id:randomUUID()},user=randomUUID();
  let device:PairedDevice={...identity,code:'CX-TEST',device_credential:'test-only',grant_public_key:'test-only',offline_enabled:true};
  let grant:LocalGrant|undefined,seen:string|undefined;
  const cache:LocalIdentityCache={device:async()=>device,saveDevice:async v=>{device=v;},grant:async()=>grant,saveGrant:async(v,at)=>{grant=v;seen=at;},removeGrant:async()=>{grant=undefined;},reserveAttempt:async()=>{},seen:async(_login,at)=>{seen=at;},lastSeen:async()=>seen};
  // Temporal tests keep crypto/transport in memory. The offline-auth suite
  // separately exercises signed grants, DPAPI and real SQLite persistence.
  const crypto={hashPassword:async(v:string)=>'hash:'+v,verifyPassword:async(hash:string,v:string)=>hash==='hash:'+v,verifyGrant:(value:string)=>JSON.parse(value) as AuthorizedContext};
  const gateway={enroll:async()=>device,logout:async()=>{},login:async(_login:string,_password:string,_device:PairedDevice|undefined,_id:string,sessionHours=1)=>{
    requested=sessionHours;
    if(denied)throw new ApplicationError('INVALID_CREDENTIALS','Negado.','unauthenticated');
    const context:AuthorizedContext={...identity,user_id:user,permissions:['sales.create'],permissions_version:1,authorization_id:randomUUID(),authorization_origin:'online',authorized_at:new Date(now).toISOString(),expires_at:new Date(now+sessionHours*3600000).toISOString()};
    return {device,context,authorization:JSON.stringify({...context,authorization_origin:'offline',expires_at:new Date(now+grantHours*3600000).toISOString()})};
  }};
  const create=()=>new LocalAuthService({storeId:identity.store_id,deviceId:identity.device_id,cache,gateway,crypto,clock:{now:()=>new Date(now)},...(hours===undefined?{}:{sessionHours:async()=>hours!})});
  return {create,start,setTime:(at:number)=>{now=at;},setHours:(value:number)=>{hours=value;},requested:()=>requested,grant:()=>grant,deny:()=>{denied=true;}};
}

test('Windows online envia 24 horas por padrão e vence antes/no instante/depois do limite absoluto',async()=>{
  const f=fixture(),auth=f.create(),login=await auth.loginOnline('operator','secret');
  assert.equal(f.requested(),24);assert.equal(Date.parse(login.session_expires_at)-f.start,86400000);
  f.setTime(f.start+86400000-1);assert.equal((await auth.getContext()).session_expires_at,login.session_expires_at);
  f.setTime(f.start+86400000);await assert.rejects(auth.getContext(),fails('AUTHENTICATION_REQUIRED'));
  f.setTime(f.start+86400000+1);await assert.rejects(auth.getContext(),fails('AUTHENTICATION_REQUIRED'));
});

test('Windows offline usa 24 horas sem estender a autorização assinada',async()=>{
  const f=fixture(),auth=f.create();await auth.loginOnline('operator','secret');
  const proof=f.grant()!.authorization;await auth.logout();
  const login=await auth.loginOffline('operator','secret');assert.equal(Date.parse(login.session_expires_at)-f.start,86400000);
  assert.equal(login.context.expires_at,new Date(f.start+168*3600000).toISOString());
  f.setTime(f.start+86400000-1);await auth.getContext();
  f.setTime(f.start+86400000);await assert.rejects(auth.getContext(),fails('AUTHENTICATION_REQUIRED'));
  f.setTime(f.start+86400001);await assert.rejects(auth.getContext(),fails('AUTHENTICATION_REQUIRED'));
  assert.equal(f.grant()!.authorization,proof);
});

test('autorização offline menor encerra o acesso com motivo próprio, inclusive após suspensão',async()=>{
  const f=fixture(2),auth=f.create();await auth.loginOnline('operator','secret');
  const login=await auth.loginOffline('operator','secret');assert.equal(login.session_expires_at,new Date(f.start+7200000).toISOString());
  f.setTime(f.start+7200000-1);await auth.getContext();
  f.setTime(f.start+7200000);await assert.rejects(auth.getContext(),fails('OFFLINE_AUTHORIZATION_EXPIRED'));
  f.setTime(f.start+86400000);await assert.rejects(auth.getContext(),fails('OFFLINE_AUTHORIZATION_EXPIRED'));
  await assert.rejects(auth.loginOffline('operator','secret'),fails('OFFLINE_AUTHORIZATION_EXPIRED'));
});

test('escolher prazo menor vale no próximo login, sem estender ou reduzir a sessão em andamento',async()=>{
  const f=fixture();f.setHours(24);const auth=f.create(),first=await auth.loginOnline('operator','secret');
  f.setHours(1);f.setTime(f.start+60000);assert.equal((await auth.getContext()).session_expires_at,first.session_expires_at);
  const second=await auth.loginOnline('operator','secret');assert.equal(f.requested(),1);assert.equal(Date.parse(second.session_expires_at)-(f.start+60000),3600000);
  const offline=await auth.loginOffline('operator','secret');assert.equal(offline.session_expires_at,second.session_expires_at);
  f.setHours(24);f.setTime(f.start+3660000);await assert.rejects(auth.getContext(),fails('AUTHENTICATION_REQUIRED'));
});

test('reabrir o processo e sair não restauram uma sessão; negação online invalida o acesso offline anterior',async()=>{
  const f=fixture(),auth=f.create();await auth.loginOnline('operator','secret');
  const reopened=f.create();await assert.rejects(reopened.getContext(),fails('AUTHENTICATION_REQUIRED'));
  await reopened.loginOffline('operator','secret');await reopened.logout();await assert.rejects(reopened.getContext(),fails('AUTHENTICATION_REQUIRED'));
  f.deny();await assert.rejects(auth.loginOnline('operator','revoked'),fails('INVALID_CREDENTIALS'));
  assert.equal(f.grant(),undefined);await assert.rejects(auth.getContext(),fails('AUTHENTICATION_REQUIRED'));
  await assert.rejects(auth.loginOffline('operator','secret'),fails('INVALID_OFFLINE_CREDENTIALS'));
});
