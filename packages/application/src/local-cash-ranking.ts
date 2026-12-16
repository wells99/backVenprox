import type {BusinessContext} from './business-ports.js';
import type {Clock} from './ports.js';
import type {ReadService} from './read-service.js';
type CashRankingData=Awaited<ReturnType<ReadService['cashRanking']>>;
import {ApplicationError} from './application-error.js';
import {businessDate} from '../../domain/src/cash.js';

// Native process memory only: isolated by authenticated user, never renderer storage.
export class LocalCashRanking {
 private cache=new Map<string,CashRankingData>();
 constructor(readonly storeId:string,readonly deviceId:string,readonly clock:Clock,readonly fetchRanking:()=>Promise<CashRankingData>){}
 async get(context:BusinessContext){
  const now=this.clock.now().toISOString();
  if(context.store_id!==this.storeId||context.device_id!==this.deviceId)throw new ApplicationError('SCOPE_MISMATCH','Escopo inválido.','forbidden');
  if(context.expires_at<=now||context.authorized_at>now)throw new ApplicationError('AUTHENTICATION_REQUIRED','Renove a autenticação.','unauthenticated');
  if(!context.permissions.includes('sales.read'))throw new ApplicationError('PERMISSION_DENIED','Permissão insuficiente.','forbidden');
  const key=context.user_id+':'+context.authorization_id,previous=this.cache.get(key),age=previous?Date.parse(now)-Date.parse(previous.as_of):Infinity;
  const today=previous&&businessDate(now,previous.period.time_zone)===previous.period.business_date;
  if(previous&&today&&age>=0&&age<60000)return {ranking:previous,cache_state:'cached' as const,reason:null};
  let reason='OFFLINE';
  if(context.authorization_origin==='online')try{
   const ranking=await this.fetchRanking();
   if(ranking.store_id!==this.storeId||ranking.as_of>now&&Date.parse(ranking.as_of)-Date.parse(now)>60000)throw new ApplicationError('RANKING_SCOPE_MISMATCH','Ranking incompatível com a loja ou relógio.','forbidden');
   if(Date.parse(now)-Date.parse(ranking.as_of)>60000)throw new ApplicationError('RANKING_TOO_OLD','Resposta de ranking desatualizada.','unavailable');
   if(this.cache.size>20)this.cache.clear();this.cache.set(key,ranking);
   return {ranking,cache_state:'fresh' as const,reason:null};
  }catch(error){
   if(error instanceof ApplicationError&&['unauthenticated','forbidden'].includes(error.kind)){this.cache.delete(key);throw error;}
   reason=error instanceof ApplicationError?error.code:'RANKING_UNAVAILABLE';
  }
  // An old business date is displayed with its actual date, never relabelled as today.
  return {ranking:previous&&age>=0&&age<=86400000?previous:null,cache_state:previous&&age>=0&&age<=86400000?'stale' as const:'unavailable' as const,reason};
 }
}
