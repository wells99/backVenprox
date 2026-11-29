import { Type } from 'typebox';
import { RequestIdSchema, UuidSchema, UtcInstantSchema, successSchema } from './common.js';
const closed = { additionalProperties:false };
export const ReceiptJobSchema = Type.Object({id:UuidSchema,sale_id:UuidSchema,profile:Type.Union(['A4','80mm','58mm'].map(v=>Type.Literal(v))),state:Type.Union(['dispatching','submitted','uncertain'].map(v=>Type.Literal(v))),created_at:UtcInstantSchema,layout_version:Type.Literal(1),snapshot_hash:Type.String({pattern:'^[a-f0-9]{64}$'})},closed);
export const ReceiptPreviewResponse=successSchema(Type.Object({text:Type.String({maxLength:262144})},closed));
export const ReceiptJobResponse=successSchema(Type.Object({job:Type.Union([ReceiptJobSchema,Type.Null()])},closed));
export const receiptCommands = Type.Union([
  Type.Object({type:Type.Literal('receipts.getPreview'),request_id:RequestIdSchema,sale_id:UuidSchema},closed),
  Type.Object({type:Type.Literal('receipts.getJob'),request_id:RequestIdSchema,sale_id:UuidSchema,intention_id:UuidSchema},closed),
  Type.Object({type:Type.Literal('receipts.requestPrint'),request_id:RequestIdSchema,sale_id:UuidSchema,intention_id:UuidSchema,profile:Type.Union(['A4','80mm','58mm'].map(v=>Type.Literal(v)))},closed),
]);
