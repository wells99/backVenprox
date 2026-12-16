import type {ReadTransaction} from './read-ports.js';
import {ApplicationError} from './application-error.js';
import {businessDate} from '../../domain/src/cash.js';

export const safeCents=(value:string|bigint)=>{const n=BigInt(value);if(n>BigInt(Number.MAX_SAFE_INTEGER)||n<BigInt(-Number.MAX_SAFE_INTEGER))throw new ApplicationError('REPORT_OUT_OF_RANGE','Total fora da faixa suportada.','content');return Number(n);};
const methods=['cash','credit','debit','pix'] as const;
export async function sessionAnalytics(tx:ReadTransaction,id:string){
 const {totals,movements}=await tx.read.cashSummary(id);
 const n=(key:string)=>safeCents(totals[key]??'0');
 const by=(kinds:string[])=>Object.fromEntries(methods.map(method=>[method,safeCents(movements.filter(m=>m.method===method&&kinds.includes(m.kind)).reduce((sum,m)=>sum+BigInt(m.amount),0n))])) as Record<typeof methods[number],number>;
 const sale=by(['sale']),refund=by(['refund']),credit=by(['credit_receipt']),creditReversal=by(['credit_reversal']),adjustments=by(['supply','withdrawal']),expected=by(['opening','supply','withdrawal','sale','refund','credit_receipt','credit_reversal']);
 const receipt=Object.fromEntries(methods.map(m=>[m,safeCents(BigInt(sale[m])+BigInt(refund[m])+BigInt(credit[m])+BigInt(creditReversal[m]))]));
 return {gross_sales_cents:n('gross'),sale_count:n('sale_count'),refunds_cents:n('refunded'),refund_count:n('refund_count'),net_sales_cents:safeCents(BigInt(n('gross'))-BigInt(n('refunded'))),sales_receipts_by_method:sale,refunds_by_method:refund,credit_receipts_by_method:credit,credit_reversals_by_method:creditReversal,adjustments_by_method:adjustments,net_receipts_by_method:receipt,net_receipts_cents:safeCents(Object.values(receipt).reduce((sum,v)=>sum+BigInt(v),0n)),expected_by_method:expected};
}
// Find midnight by date, including 23/25-hour days and historical offset changes.
export function todayPeriod(at:string,timeZone:string){
 const date=businessDate(at,timeZone);if(!date)throw new ApplicationError('INVALID_TIME_ZONE','Fuso comercial inválido.','content');
 const instant=Date.parse(at);
 const boundary=(after:boolean)=>{let low=instant-48*3600000,high=instant+48*3600000;while(low<high){const mid=Math.floor((low+high)/2),d=businessDate(new Date(mid).toISOString(),timeZone)!;if(after?d>date:d>=date)high=mid;else low=mid+1;}return new Date(low).toISOString();};
 return {business_date:date,time_zone:timeZone,from:boundary(false),to:boundary(true),interval:'[from,to)' as const};
}
