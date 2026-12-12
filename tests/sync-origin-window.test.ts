import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SyncService } from '../packages/application/src/sync-service.js';
import type { OriginEvidence, SyncDependencies, SyncEnvelope, SyncTransaction } from '../packages/application/src/sync-ports.js';
import { syncHashValue } from '../packages/infrastructure/security/src/sync-validation.js';

test('login auditado após a emissão do contexto comprova operações posteriores, inclusive históricas', async () => {
  const context = { store_id:'store', device_id:'device', user_id:'user', permissions:['sales.create' as const], permissions_version:2,
    authorization_id:'session', authorization_origin:'online' as const, authorized_at:'2026-12-12T00:06:17.397Z', expires_at:'2026-12-12T01:06:15.546Z' };
  const envelope: SyncEnvelope = { protocol_version:1, payload_version:1, operation_id:'operation', device_seq:'2', dependencies:[], payload_hash:'0'.repeat(64),
    store_id:'store', device_id:'device', type:'sale.completed', payload:{}, occurred_at_device:'2026-12-12T00:07:56.625Z', origin_authorization:{context, signature:null} };
  const evidence: OriginEvidence = { user_version:2, permissions:['sales.create'], session_user_id:'user', session_expires:context.expires_at,
    session_revoked_at:null, grant:null, authorizations:[{occurred_at:'2026-12-12T00:06:20.276Z', permissions_version:2}] };
  const service = new SyncService({ clock:{now:()=>new Date('2026-12-12T04:00:00Z')}, hashValue:syncHashValue } as SyncDependencies);
  const validate = (event=envelope, proof=evidence) => service.validateOrigin({sync:{originEvidence:async()=>proof}} as unknown as SyncTransaction,event);
  await validate();
  // Logout after the operation does not invalidate the historical fact.
  await validate(envelope,{...evidence,session_revoked_at:'2026-12-12T00:08:00.000Z'});
  const unproven = {code:'ORIGIN_AUTHORIZATION_UNPROVEN'};
  await assert.rejects(validate({...envelope,occurred_at_device:'2026-12-12T00:06:19.000Z'}),unproven);
  await assert.rejects(validate(envelope,{...evidence,authorizations:[]}),unproven);
  await assert.rejects(validate(envelope,{...evidence,authorizations:[{...evidence.authorizations[0]!,permissions_version:1}]}),unproven);
  await assert.rejects(validate(envelope,{...evidence,session_user_id:'other-user'}),unproven);
  await assert.rejects(validate(envelope,{...evidence,user_version:3}),unproven);
  await assert.rejects(validate(envelope,{...evidence,permissions:['sales.read']}),unproven);
  await assert.rejects(validate(envelope,{...evidence,session_revoked_at:envelope.occurred_at_device}),unproven);
  await assert.rejects(validate(envelope,{...evidence,session_expires:'2026-12-12T01:00:00.000Z'}),unproven);
  const extended = {...envelope,origin_authorization:{context:{...context,expires_at:'2026-12-13T01:06:15.546Z'},signature:null}};
  await assert.rejects(validate(extended,{...evidence,session_expires:extended.origin_authorization.context.expires_at}),unproven);
  await assert.rejects(validate({...envelope,occurred_at_device:context.expires_at}),{code:'ORIGIN_AUTHORIZATION_INVALID'});
});
