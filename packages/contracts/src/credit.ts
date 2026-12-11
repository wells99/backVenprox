import { Type } from 'typebox';
import { UuidSchema as uuid,RequestIdSchema,DecimalCursorSchema as cursor,UtcInstantSchema as instant,successSchema } from './common.js';
import { SaleCompletedEvent } from './sales.js';
import { SaleReversedEvent } from './reversals.js';
import { CashMovement } from './cash.js';
const closed={additionalProperties:false},money=Type.Integer({minimum:0,maximum:999999999}),positive=Type.Integer({minimum:1,maximum:999999999}),method=Type.Union(['cash','credit','debit','pix'].map(v=>Type.Literal(v))),nullableId=Type.Union([uuid,Type.Null()]);
export const CreditEntry=Type.Object({id:uuid,store_id:uuid,customer_id:uuid,customer_name:Type.String({maxLength:120}),device_id:uuid,operator_id:uuid,kind:Type.Union(['increase','decrease','receipt','reversal'].map(v=>Type.Literal(v))),amount_cents:positive,delta_cents:Type.Integer({minimum:-999999999,maximum:999999999}),before_cents:money,after_cents:money,reason:Type.String({minLength:1,maxLength:300}),occurred_at:instant,method:Type.Union([method,Type.Null()]),session_id:nullableId,cash_movement_id:nullableId,reverses_id:nullableId},closed);
export const CreditInput=Type.Object({customer_id:uuid,kind:CreditEntry.properties.kind,amount_cents:positive,reason:CreditEntry.properties.reason,expected_version:Type.Integer({minimum:0,maximum:Number.MAX_SAFE_INTEGER}),method:Type.Optional(method),session_id:Type.Optional(uuid),reverses_id:Type.Optional(uuid)},closed);
export const CreditHistoryQuery=Type.Object({after:Type.Optional(cursor),limit:Type.Optional(Type.Integer({minimum:1,maximum:100}))},closed);
export const CreditHistory=Type.Object({customer:Type.Object({id:uuid,name:Type.String(),phone:Type.Union([Type.String(),Type.Null()]),email:Type.Union([Type.String(),Type.Null()]),active:Type.Boolean(),version:Type.Integer({minimum:1})},closed),balance_cents:Type.Integer({minimum:-Number.MAX_SAFE_INTEGER,maximum:Number.MAX_SAFE_INTEGER}),version:Type.Integer({minimum:0}),items:Type.Array(Type.Object({...CreditEntry.properties,reversed_by:nullableId,sync_status:Type.Union(['pending','acknowledged','received'].map(v=>Type.Literal(v)))},closed),{maxItems:100}),next_cursor:Type.Union([cursor,Type.Null()]),scope:Type.Union([Type.Literal('local_terminal'),Type.Literal('server_received')]),as_of:instant},closed);
export const CreditResult=Type.Object({entry:CreditEntry,balance_cents:money,version:Type.Integer({minimum:1})},closed);
export const CreditEvent=Type.Object({entry:CreditEntry,movement:Type.Union([Type.Object({...CashMovement.properties,store_id:uuid},closed),Type.Null()])},closed);
export const CreditPaymentEvent=Type.Object({...CreditEvent.properties,sale:Type.Optional(SaleCompletedEvent),reversal:Type.Optional(SaleReversedEvent)},closed);
export const creditCommands=Type.Union([
  Type.Object({type:Type.Literal('credit.history'),request_id:RequestIdSchema,customer_id:uuid,query:CreditHistoryQuery},closed),
  Type.Object({type:Type.Literal('credit.record'),request_id:RequestIdSchema,intention_id:uuid,input:CreditInput},closed),
]);
export const CreditHistoryResponse=successSchema(CreditHistory);
