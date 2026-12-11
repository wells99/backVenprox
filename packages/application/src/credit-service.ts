import { BusinessBase,businessError,businessConflict } from './business-base.js';
import type { BusinessContext,BusinessDependencies,BusinessTransaction } from './business-ports.js';
import type { CreditEntry,CreditInput } from './credit-ports.js';
import type { CashMovement } from './cash-ports.js';
import { CreditSale } from './credit-sale.js';
import { CashService } from './cash-service.js';
import { ApplicationError } from './application-error.js';
import { catalogText } from '../../domain/src/catalog-stock.js';
import { creditAfter,creditLimit } from '../../domain/src/credit.js';
import { movementCursor,parseMovementCursor } from '../../domain/src/cursors.js';
export class CreditService extends BusinessBase {
  readonly cash:CashService;
  constructor(deps:BusinessDependencies,readonly deviceCode:()=>Promise<string>=async()=>''){super(deps);this.cash=new CashService(deps);}
  async history(context:BusinessContext,customerId:string,query:{after?:string;limit?:number}={}){
    this.authorize(context,'catalog.read');const limit=query.limit??50,after=query.after?parseMovementCursor(query.after):undefined;
    if(!Number.isInteger(limit)||limit<1||limit>100||query.after&&!after)throw businessError('INVALID_CURSOR');
    return this.transaction(async tx=>{
      const customer=await tx.business.customer(customerId);if(!customer)throw new ApplicationError('ENTITY_NOT_FOUND','Cliente não encontrado.','not_found');
      const rows=await tx.business.creditEntries(customerId,{limit,...(after?{after_at:after.at,after_id:after.id}:{})});const items=rows.slice(0,limit);
      return {customer:{id:customer.id,name:customer.name,phone:customer.phone,email:customer.email,active:customer.active,version:customer.version},...await tx.business.creditBalance(customerId),items:await Promise.all(items.map(async entry=>({...entry,reversed_by:(await tx.business.creditReversal(entry.id))?.id??null,sync_status:this.deps.local?await tx.business.creditSync(entry.id):'received'}))),next_cursor:rows.length>limit?movementCursor(items.at(-1)!.occurred_at,items.at(-1)!.id):null,scope:this.scope(),as_of:this.now()};
    });
  }
  async record(context:BusinessContext,intention:string,input:CreditInput){
    this.authorize(context,'credit.manage');this.cash.local();
    const reason=catalogText(input.reason,300,true);
    if(!reason)throw businessError('CREDIT_REASON_REQUIRED','Informe um motivo de até 300 caracteres.');
    if(!['increase','decrease','receipt','reversal'].includes(input.kind)||!Number.isSafeInteger(input.amount_cents)||input.amount_cents<=0||input.amount_cents>creditLimit||!Number.isSafeInteger(input.expected_version)||input.expected_version<0)throw businessError('INVALID_CREDIT_VALUE','Informe um valor válido maior que zero.');
    const code=input.session_id&&(input.kind==='receipt'||input.kind==='decrease')?await this.deviceCode():'';
    return this.transaction(tx=>this.replay(tx,context,intention,{kind:'credit.record',input:{...input,reason}},async()=>{
      const customer=await tx.business.customer(input.customer_id);if(!customer)throw new ApplicationError('ENTITY_NOT_FOUND','Cliente não encontrado.','not_found');
      const balance=await tx.business.creditBalance(customer.id);if(balance.version!==input.expected_version)throw businessConflict('CREDIT_VERSION_CONFLICT','O histórico mudou. Atualize e confira o saldo antes de lançar.');
      const original=input.reverses_id?await tx.business.creditEntry(input.reverses_id):undefined;
      if(input.kind==='reversal'&&(!original||original.customer_id!==customer.id||original.kind==='reversal'||await tx.business.creditReversal(original.id)||input.amount_cents!==original.amount_cents))throw businessConflict('CREDIT_ALREADY_REVERSED','O lançamento não pode ser revertido ou já possui reversão.');
      if(input.kind!=='reversal'&&input.reverses_id)throw businessError('INVALID_CREDIT_REVERSAL');
      const delta=input.kind==='reversal'?-original!.delta_cents:input.kind==='increase'?input.amount_cents:-input.amount_cents;
      const after=creditAfter(balance.balance_cents,delta);if(after===undefined)throw businessError('CREDIT_INSUFFICIENT_BALANCE','O lançamento não pode deixar a dívida negativa nem exceder o limite.');
      const paymentKind=input.kind==='receipt'||input.kind==='decrease'&&Boolean(input.session_id);
      const method=input.kind==='reversal'?original!.method:paymentKind?input.method??null:null;
      if(paymentKind&&!['cash','credit','debit','pix'].includes(method??''))throw businessError('INVALID_CREDIT_METHOD','Informe o meio do recebimento.');
      const affectsCash=input.kind==='reversal'?original!.session_id!==null:Boolean(input.session_id);
      if(!paymentKind&&input.kind!=='reversal'&&input.session_id||input.kind==='reversal'&&Boolean(input.session_id)!==affectsCash)throw businessError('INVALID_CREDIT_CASH','A reversão deve compensar o efeito original no caixa atual.');
      const entry:CreditEntry={id:intention,store_id:this.deps.storeId,customer_id:customer.id,customer_name:customer.name,device_id:this.deps.deviceId,operator_id:context.user_id,kind:input.kind,amount_cents:input.amount_cents,delta_cents:delta,before_cents:balance.balance_cents,after_cents:after,reason,occurred_at:this.now(),method,session_id:affectsCash?input.session_id??null:null,cash_movement_id:affectsCash?this.deps.ids.generate():null,reverses_id:original?.id??null};
      const linked=original?await tx.business.sale(original.id):undefined;
      const paymentSale=affectsCash&&input.kind!=='reversal',paymentReversal=affectsCash&&input.kind==='reversal'&&Boolean(linked);
      const sequence=paymentSale?await tx.sequences.next(this.deps.deviceId):undefined;
      const helper=new CreditSale(this.deps);
      const sale=paymentSale?await helper.record(tx,context,entry,code,sequence!):undefined;
      const reversal=paymentReversal?await helper.reverse(tx,context,entry,linked!):undefined;
      const movement=affectsCash&&!sale&&!reversal?await this.movement(tx,context,entry):null;
      await tx.business.insertCreditEntry(entry);
      await this.event(tx,context,intention,sale||reversal?'credit.recorded.v2':'credit.recorded.v1',{entry,movement,...(sale?{sale}:{}),...(reversal?{reversal}:{})},sequence);
      return {entry,balance_cents:after,version:balance.version+1};
    }));
  }
  private async movement(tx:BusinessTransaction,context:BusinessContext,entry:CreditEntry):Promise<CashMovement>{
    if(!entry.session_id||!entry.method||!entry.cash_movement_id)throw businessConflict('CASH_SESSION_REQUIRED','Abra o caixa deste terminal antes de continuar.');
    const session=await tx.business.cashSession(entry.session_id);if(!session||session.device_id!==this.deps.deviceId||session.status!=='open')throw businessConflict('CASH_SESSION_REQUIRED','Abra o caixa deste terminal antes de continuar.');
    const movement:CashMovement={id:entry.cash_movement_id,store_id:this.deps.storeId,session_id:session.id,device_id:this.deps.deviceId,operator_id:context.user_id,operation_id:entry.id,origin_id:entry.id,component_id:entry.id,kind:entry.kind==='reversal'?'credit_reversal':'credit_receipt',method:entry.method,amount_cents:entry.kind==='reversal'?-entry.amount_cents:entry.amount_cents,reason:entry.reason,occurred_at:entry.occurred_at};
    await tx.business.appendCashMovement(movement);await tx.business.cashTotals(session.id);await tx.business.bumpCashSession(session.id);return movement;
  }
}
