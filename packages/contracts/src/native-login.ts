import { Type } from 'typebox';
import { RequestIdSchema } from './common.js';
const closed={additionalProperties:false};
export const nativeLoginCommands=Type.Union([
  Type.Object({type:Type.Union([Type.Literal('auth.getRemembered'),Type.Literal('auth.warmup')]),request_id:RequestIdSchema},closed),
  Type.Object({type:Type.Literal('auth.saveRemembered'),request_id:RequestIdSchema,remember:Type.Literal(false)},closed),
  Type.Object({type:Type.Literal('auth.saveRemembered'),request_id:RequestIdSchema,remember:Type.Literal(true),login:Type.String({minLength:1,maxLength:120}),password:Type.String({minLength:1,maxLength:128})},closed),
]);
