import {Value} from 'typebox/value';
import type {TSchema} from 'typebox';
import {AuthResponse,DevicesResponse,RecoverDeviceResponse} from '../../../contracts/src/auth.js';
import {DeviceStateResponse,ReceiptResponse,RecoveryHistoryResponse} from '../../../contracts/src/sync.js';
import {ManifestResponse,SnapshotPageResponse} from '../../../contracts/src/download.js';
import type {SyncEnvelope,SyncReceipt} from '../../../application/src/sync-ports.js';
import type {SnapshotManifest,SnapshotPage} from '../../../application/src/publication-ports.js';
import {ApplicationError} from '../../../application/src/application-error.js';

export async function openRecoveryGateway(origin:string,store:string,login:string,password:string){
  const url=new URL(origin);
  if(url.origin!==origin||url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))throw new Error('INVALID_RECOVERY_ORIGIN');
  let cookies='',csrf='',credential='';
  async function request(path:string,schema:TSchema,body?:unknown,budgetMs=240000){
    const deadline=Date.now()+budgetMs;let response:Response|undefined;
    // Render free-tier wake-up can take 1–2 minutes. Retry only transport and
    // temporary gateway failures; a rejected login/permission is definitive.
    while(Date.now()<deadline){
      try{response=await fetch(origin+path,{method:body===undefined?'GET':'POST',redirect:'error',headers:{'x-venprox-store-id':store,origin,...(body!==undefined?{'content-type':'application/json'}:{}),...(cookies?{cookie:cookies,'x-csrf-token':csrf}:{}),...(credential?{'x-device-credential':credential}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(Math.max(1,Math.min(180000,deadline-Date.now())))});}catch{response=undefined;}
      if(response&&![502,503,504].includes(response.status))break;
      await response?.body?.cancel();response=undefined;
      if(deadline-Date.now()<2000)break;
      await new Promise(done=>setTimeout(done,2000));
    }
    if(!response)throw new ApplicationError('RECOVERY_SERVER_UNAVAILABLE','O servidor ainda não respondeu. A recuperação está preservada; aguarde a conexão e tente novamente.','unavailable',true);
    const text=await response.text();if(text.length>8*1024*1024)throw new ApplicationError('REMOTE_CONTRACT_INVALID','Resposta excedeu o limite.','unavailable');
    let value:unknown;try{value=JSON.parse(text);}catch{throw new ApplicationError('REMOTE_CONTRACT_INVALID','Resposta inválida do servidor.','unavailable');}
    if(!response.ok){const code=response.status===404?'RECOVERY_SERVER_UPGRADE_REQUIRED':(value as {error?:{code?:string}})?.error?.code??'RECOVERY_REMOTE_REJECTED';throw new ApplicationError(code,response.status===404?'Atualize o servidor antes de ativar esta recuperação.':response.status===401?'Confira o usuário e a senha da loja.':'O servidor recusou esta etapa de recuperação. A cópia está preservada.',response.status===401?'unauthenticated':'conflict');}
    if(!Value.Check(schema,value))throw new ApplicationError('REMOTE_CONTRACT_INVALID','Resposta de recuperação inválida.','unavailable');
    return {value:value as {data:unknown},response};
  }
  const session=await request('/api/v1/auth/login',AuthResponse,{login,password});
  const data=session.value.data as {context:{store_id:string;authorization_origin:string;permissions:string[]};csrf_token:string};
  cookies=session.response.headers.getSetCookie().map(c=>c.split(';')[0]!).join('; ');csrf=data.csrf_token;
  if(data.context.store_id!==store||data.context.authorization_origin!=='online'||!['recovery.manage','users.manage','devices.manage'].every(p=>data.context.permissions.includes(p)))throw new ApplicationError('PERMISSION_DENIED','Entre com um administrador autorizado a recuperar esta loja.','forbidden');
  return {
    devices:async()=>((await request('/api/v1/admin/devices',DevicesResponse)).value.data as {items:{id:string;code:string;active:boolean;version:number}[]}).items,
    claim:async(id:string,input:{operation_id:string;expected_version:number;device_credential:string;copy_id:string})=>{
      const result=(await request('/api/v1/admin/devices/'+id+'/recover',RecoverDeviceResponse,input)).value.data as {device_id:string;store_id:string;code:string;version:number;grant_public_key:string;recovered_at:string};
      if(result.device_id!==id||result.store_id!==store)throw new ApplicationError('RECOVERY_SCOPE_MISMATCH','Resposta de outra instalação.','forbidden');
      credential=input.device_credential;return result;
    },
    state:async()=>(await request('/api/v1/sync/device-state',DeviceStateResponse)).value.data as {received_seq:string;store_id:string;device_id:string},
    receipt:async(id:string)=>(await request('/api/v1/sync/receipts/'+id,ReceiptResponse)).value.data as SyncReceipt,
    history:async(after:string)=>(await request('/api/v1/admin/recovery/history?after='+after+'&limit=50',RecoveryHistoryResponse)).value.data as {frontier:string;items:{envelope:SyncEnvelope;receipt:SyncReceipt}[]},
    snapshot:async()=>{
      const manifest=(await request('/api/v1/sync/snapshots',ManifestResponse,{kind:'operational'})).value.data as SnapshotManifest;
      if(manifest.store_id!==store||manifest.kind!=='operational'||manifest.state!=='ready')throw new ApplicationError('RECOVERY_SCOPE_MISMATCH','Captura de recuperação inválida.','conflict');
      const pages:SnapshotPage[]=[];for(const p of manifest.pages)pages.push((await request(`/api/v1/sync/snapshots/${manifest.id}/pages/${p.page}`,SnapshotPageResponse)).value.data as SnapshotPage);
      return {manifest,pages};
    },
    close:async()=>{try{await request('/api/v1/auth/logout',{type:'object'},{},5000);}catch{/* A failed logout never discards the staged recovery. */}},
  };
}
export type RecoveryGateway=Awaited<ReturnType<typeof openRecoveryGateway>>;
