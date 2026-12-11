import { BusinessBase, businessConflict, businessError } from './business-base.js';
import type { BusinessContext, BusinessTransaction } from './business-ports.js';
import type { CreditEntry } from './credit-ports.js';
import type { Sale, SaleAggregate, SaleItem } from './sales-ports.js';
import type { ReversalAggregate, SaleReversal } from './reversal-ports.js';
import type { CashMovement } from './cash-ports.js';

export type CreditPaymentSale=SaleAggregate & {schema_version:1;stock_movement_ids:[];cash_movement_ids:{payment_id:string;id:string}[];dependencies:{cash_session_id:string}};
export type CreditPaymentReversal=ReversalAggregate & {schema_version:1;cash_movement_ids:{payment_id:string;id:string}[];dependencies:{sale_id:string;cash_session_id:string}};

// Called only inside the credit transaction. The payment is the sole cash entry.
export class CreditSale extends BusinessBase {
  async record(tx:BusinessTransaction,context:BusinessContext,entry:CreditEntry,code:string,sequence:string):Promise<CreditPaymentSale> {
    if(!/^CX[0-9]{2,12}$/.test(code))throw businessError('DEVICE_CODE_REQUIRED');
    const session=await this.session(tx,entry),settings=await tx.business.settings();
    const sale:Sale={id:entry.id,store_id:entry.store_id,device_id:entry.device_id,device_code:code,device_seq:sequence,number:`${code}-${sequence.padStart(6,'0')}`,session_id:session.id,operator_id:entry.operator_id,customer_id:entry.customer_id,customer_name:entry.customer_name,note:entry.reason,business_date:session.business_date,time_zone:session.time_zone,subtotal_cents:entry.amount_cents,discount_cents:0,sale_discount_cents:0,total_cents:entry.amount_cents,tendered_cents:entry.amount_cents,change_cents:0,stock_policy:'permissive',settings_version:settings.version,pricing_policy:'catalog_integer_positive_v1',authorization_context:JSON.stringify(context),completion_intention_id:entry.id,completion_hash:this.deps.hash({entry}),draft_version:1,local_commit_at:entry.occurred_at};
    const item:SaleItem={id:entry.id,store_id:entry.store_id,sale_id:sale.id,product_id:null,product_version:null,line_type:'manual',description:('Pagamento - '+entry.customer_name).slice(0,120),unit:'unit',price_cents:entry.amount_cents,unit_cost_cents:null,quantity_milli:1000,item_discount_cents:0,subtotal_cents:entry.amount_cents,sale_discount_cents:0,total_cents:entry.amount_cents,cost_total_cents:null};
    const payment={id:entry.id,store_id:entry.store_id,sale_id:sale.id,method:entry.method!,applied_cents:entry.amount_cents,tendered_cents:entry.amount_cents,change_cents:0,confirmation:'manual' as const};
    await tx.business.insertSale(sale);await tx.business.insertSaleItem(item);await tx.business.insertSalePayment(payment);
    await this.cash(tx,entry,'sale',sale.id,entry.amount_cents,'Venda');
    return {schema_version:1,sale,items:[item],payments:[payment],stock_movement_ids:[],cash_movement_ids:[{payment_id:payment.id,id:entry.cash_movement_id!}],dependencies:{cash_session_id:session.id}};
  }
  async reverse(tx:BusinessTransaction,context:BusinessContext,entry:CreditEntry,original:SaleAggregate):Promise<CreditPaymentReversal> {
    await this.session(tx,entry);
    if(await tx.business.reversalForSale(original.sale.id))throw businessConflict('CREDIT_ALREADY_REVERSED');
    const reversal:SaleReversal={id:entry.id,store_id:entry.store_id,sale_id:original.sale.id,device_id:entry.device_id,session_id:entry.session_id!,operator_id:entry.operator_id,intention_id:entry.id,reason:entry.reason,total_cents:entry.amount_cents,occurred_at:entry.occurred_at,authorization_context:JSON.stringify(context)};
    const items=original.items.map(item=>({id:this.deps.ids.generate(),store_id:entry.store_id,reversal_id:entry.id,sale_id:original.sale.id,sale_item_id:item.id,quantity_milli:item.quantity_milli,amount_cents:item.total_cents,stock_movement_id:null}));
    const payment={id:entry.id,store_id:entry.store_id,reversal_id:entry.id,method:entry.method!,amount_cents:entry.amount_cents,confirmation:'manual' as const};
    await tx.business.insertReversal(reversal);for(const item of items)await tx.business.insertReversalItem(item);await tx.business.insertRefundPayment(payment);
    await this.cash(tx,entry,'refund',reversal.id,-entry.amount_cents,entry.reason);
    return {schema_version:1,reversal,items,payments:[payment],cash_movement_ids:[{payment_id:payment.id,id:entry.cash_movement_id!}],dependencies:{sale_id:original.sale.id,cash_session_id:entry.session_id!}};
  }
  private async session(tx:BusinessTransaction,entry:CreditEntry){
    const session=entry.session_id?await tx.business.cashSession(entry.session_id):undefined;
    if(!session||session.device_id!==this.deps.deviceId||session.status!=='open'||!entry.method||!entry.cash_movement_id)throw businessConflict('CASH_SESSION_REQUIRED','Abra o caixa deste terminal antes de continuar.');
    return session;
  }
  private async cash(tx:BusinessTransaction,entry:CreditEntry,kind:CashMovement['kind'],origin:string,amount:number,reason:string){
    await tx.business.appendCashMovement({id:entry.cash_movement_id!,store_id:entry.store_id,session_id:entry.session_id!,device_id:entry.device_id,operator_id:entry.operator_id,operation_id:entry.id,origin_id:origin,component_id:entry.id,kind,method:entry.method!,amount_cents:amount,reason,occurred_at:entry.occurred_at});
    await tx.business.cashTotals(entry.session_id!);await tx.business.bumpCashSession(entry.session_id!);
  }
}
