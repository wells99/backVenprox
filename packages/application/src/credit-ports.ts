import type { PaymentMethod } from './cash-ports.js';
export type CreditKind='increase'|'decrease'|'receipt'|'reversal';
export interface CreditEntry {
  id:string;store_id:string;customer_id:string;customer_name:string;device_id:string;operator_id:string;
  kind:CreditKind;amount_cents:number;delta_cents:number;before_cents:number;after_cents:number;
  reason:string;occurred_at:string;method:PaymentMethod|null;session_id:string|null;cash_movement_id:string|null;reverses_id:string|null;
}
export interface CreditInput {customer_id:string;kind:CreditKind;amount_cents:number;reason:string;expected_version:number;method?:PaymentMethod;session_id?:string;reverses_id?:string}
export interface CreditRepository {
  creditEntry(id:string):Promise<CreditEntry|undefined>;creditReversal(id:string):Promise<CreditEntry|undefined>;
  creditBalance(customerId:string):Promise<{balance_cents:number;version:number}>;
  creditEntries(customerId:string,query:{limit:number;after_at?:string;after_id?:string}):Promise<CreditEntry[]>;
  insertCreditEntry(entry:CreditEntry):Promise<void>;creditSync(id:string):Promise<'pending'|'acknowledged'|'received'>;
}
