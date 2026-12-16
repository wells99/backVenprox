import {Type} from 'typebox';
import {RequestIdSchema} from './common.js';
const closed={additionalProperties:false};
export const nativePortableCommands=Type.Union([
  Type.Object({type:Type.Literal('recovery.openWizard'),request_id:RequestIdSchema},closed),
  Type.Object({type:Type.Literal('recovery.exportPortable'),request_id:RequestIdSchema,password:Type.String({minLength:12,maxLength:128}),confirmation:Type.String({minLength:12,maxLength:128})},closed),
]);
export const internalPortableExport=Type.Object({type:Type.Literal('recovery.exportFile'),request_id:RequestIdSchema,file:Type.String({minLength:1,maxLength:2048}),password:Type.String({minLength:12,maxLength:128})},closed);
