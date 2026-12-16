import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AuthService } from '../packages/application/src/auth-service.js';
import type { AuthDevice, AuthRepository, AuthTransaction, AuthUser, Installation, AuthSession } from '../packages/application/src/auth-ports.js';
import { ApplicationError } from '../packages/application/src/application-error.js';
import Fastify from 'fastify';
import { registerAuthRoutes } from '../apps/api/src/routes/auth.js';

function fixture(role: AuthUser['role'] = 'admin') {
  const storeId=randomUUID(),userId=randomUUID(),devices=new Map<string,AuthDevice>(),sessions=new Map<string,AuthSession>(),audits:string[]=[];
  let now=Date.parse('2026-11-27T12:00:00.000Z');
  const user:AuthUser={id:userId,store_id:storeId,login_key:'owner',name:'Dono',password_hash:'hash',role,active:true,permissions_version:1,version:1};
  let installation:Installation={store_id:storeId,setup_hash:'',setup_expires:'2026-12-01T00:00:00.000Z',activated_at:'2026-11-01T00:00:00.000Z',store_name:'Teste',offline_ttl_seconds:0,next_device_code:1};
  const repo={
    initialPasswordUser:async()=>undefined,completeInitialPassword:async()=>{},
    installation:async()=>installation,saveInstallation:async(value:Installation)=>{installation=value;},
    user:async(id:string)=>id===userId?user:undefined,userByLogin:async(login:string)=>login==='owner'?user:undefined,users:async()=>[user],saveUser:async()=>{},
    sessionByAccess:async(hash:string)=>[...sessions.values()].find(s=>s.access_hash===hash),sessionByRefresh:async(hash:string)=>[...sessions.values()].find(s=>s.refresh_hash===hash),saveSession:async(session:AuthSession)=>{sessions.set(session.id,session);},revokeUserSessions:async()=>{},
    device:async(id:string)=>devices.get(id),deviceByCredential:async()=>undefined,devices:async()=>[...devices.values()],saveDevice:async(value:AuthDevice)=>{devices.set(value.id,value);},
    inviteByHash:async()=>undefined,saveInvite:async()=>{},limit:async()=>undefined,saveLimit:async()=>{},
    rolePermissions:async(userRole:AuthUser['role'])=>userRole==='admin'?['devices.manage','users.manage'] as const:['sales.create'] as const,
    saveGrant:async()=>{},revokeGrants:async()=>{},replay:async()=>undefined,saveReplay:async()=>{},
  } as unknown as AuthRepository;
  const tx:AuthTransaction={auth:repo,audit:{append:async(entry)=>{audits.push(entry.action);}} as AuthTransaction['audit']};
  let token=0;
  const service=new AuthService({storeId,unitOfWork:{run:async(work)=>work(tx)},crypto:{hashPassword:async()=> 'hash',verifyPassword:async()=>true,
    token:()=>`token-${++token}-abcdefghijklmnopqrstuvwxyz0123456789`,digest:(value)=>`digest:${value}`,fingerprint:(value)=>value,
    signGrant:()=>'',verifyGrant:()=>{throw new Error('unused');},publicKey:()=> 'public-key'},clock:{now:()=>new Date(now)},ids:{generate:randomUUID}});
  return {service,storeId,userId,devices,audits,advance:(milliseconds:number)=>{now+=milliseconds;}};
}

test('primeiro PDV é criado no login do administrador; terminais seguintes e recuperação seguem regras próprias',async()=>{
  const {service,devices}=fixture(),firstId=randomUUID();
  const first=await service.login('owner','secret','test',firstId);
  assert.equal(first.context.device_id,firstId);assert.equal(first.device?.code,'CX01');assert.ok(first.device?.device_credential);assert.equal(devices.size,1);
  await assert.rejects(service.login('owner','secret','test',randomUUID()),(error:unknown)=>error instanceof ApplicationError&&error.code==='DEVICE_INVITATION_REQUIRED');
  await assert.rejects(service.login('owner','secret','test',firstId),(error:unknown)=>error instanceof ApplicationError&&error.code==='DEVICE_RECOVERY_REQUIRED');
  assert.equal(devices.size,1);
});

test('usuário sem permissão administrativa não pode inicializar o primeiro PDV',async()=>{
  const {service,devices}=fixture('operator');
  await assert.rejects(service.login('owner','secret','test',randomUUID()),(error:unknown)=>error instanceof ApplicationError&&error.code==='PERMISSION_DENIED');
  assert.equal(devices.size,0);
});

test('login dura de 1 a 24 horas; renovar tokens não estende o prazo absoluto',async()=>{
  const f=fixture();
  for(const hours of [1,8,24]){
    const result=await f.service.login('owner','secret','test',undefined,hours);
    assert.equal(Date.parse(result.context.expires_at)-Date.parse(result.context.authorized_at),hours*3600000);
  }
  for(const hours of [0,25,1.5,NaN,Infinity])await assert.rejects(f.service.login('owner','secret','test',undefined,hours),
    (error:unknown)=>error instanceof ApplicationError&&error.code==='INVALID_SESSION_DURATION');
  const login=await f.service.login('owner','secret','test');f.advance(1800000);
  const refreshed=await f.service.refresh(login.refresh,login.csrf);
  assert.equal(refreshed.context.expires_at,login.context.expires_at);
  f.advance(1800001);
  await assert.rejects(f.service.authenticate(refreshed.access),(error:unknown)=>error instanceof ApplicationError&&error.code==='AUTHENTICATION_REQUIRED');
  await assert.rejects(f.service.refresh(refreshed.refresh,refreshed.csrf),(error:unknown)=>error instanceof ApplicationError&&error.code==='AUTHENTICATION_REQUIRED');
});

test('API mantém web em 1 hora e aceita 24 horas explícitas do Windows com cookie correspondente',async()=>{
  const f=fixture(),app=Fastify({ajv:{customOptions:{keywords:['example']}}});
  try{
    await registerAuthRoutes(app,{service:f.service,origin:'http://localhost',secureCookies:false});
    for(const hours of [undefined,24,1]){
      const response=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost'},payload:{login:'owner',password:'secret',...(hours===undefined?{}:{session_hours:hours})}});
      assert.equal(response.statusCode,200,response.body);
      const context=response.json().data.context;
      assert.equal(Date.parse(context.expires_at)-Date.parse(context.authorized_at),(hours??1)*3600000);
      assert.ok(response.cookies.some(c=>c.name==='venprox_access'&&Number(c.maxAge)===(hours??1)*3600));
    }
  }finally{await app.close();}
});

test('sessão de 24 horas preserva vencimento ao renovar e respeita logout',async()=>{
  const f=fixture(),login=await f.service.login('owner','secret','test',undefined,24);
  f.advance(86400000-1);const renewed=await f.service.refresh(login.refresh,login.csrf);
  assert.equal(renewed.context.expires_at,login.context.expires_at);
  await f.service.authenticate(renewed.access);f.advance(1);
  for(const action of [()=>f.service.authenticate(renewed.access),()=>f.service.refresh(renewed.refresh,renewed.csrf)])await assert.rejects(action,(e:unknown)=>e instanceof ApplicationError&&e.code==='AUTHENTICATION_REQUIRED');
  const next=await f.service.login('owner','secret','test',undefined,24);await f.service.logout(next.access);
  await assert.rejects(f.service.authenticate(next.access),(e:unknown)=>e instanceof ApplicationError&&e.code==='AUTHENTICATION_REQUIRED');
});
