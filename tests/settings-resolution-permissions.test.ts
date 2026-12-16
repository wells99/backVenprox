import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {SyncResolutionService} from '../packages/application/src/sync-resolution-service.js';
import type {ResolutionDependencies,ResolutionTransaction} from '../packages/application/src/sync-resolution-ports.js';
import {fails} from './financial-fixture.js';

test('toda decisão de configuração exige settings.manage antes de alterar ou rejeitar a proposta',async()=>{
  const storeId=randomUUID(),at='2026-12-12T12:00:00.000Z';
  const context={store_id:storeId,device_id:randomUUID(),user_id:randomUUID(),permissions:['recovery.manage','users.manage','catalog.write'] as const,permissions_version:1,authorization_id:randomUUID(),authorization_origin:'online' as const,authorized_at:at,expires_at:'2026-12-13T12:00:00.000Z'};
  // The fixture deliberately supplies only the reads preceding authorization.
  // Reaching mutation, audit or envelope processing would fail this test.
  const transaction={business:{lockScope:async()=>{}},resolutions:{byId:async()=>undefined,byOperation:async()=>undefined},sync:{inbox:async()=>({envelope_json:JSON.stringify({type:'settings.proposal.v1'})})}} as unknown as ResolutionTransaction;
  const deps={storeId,clock:{now:()=>new Date(at)},ids:{generate:randomUUID},hashValue:()=>'',unitOfWork:{run:async<T>(work:(tx:ResolutionTransaction)=>Promise<T>)=>work(transaction)}} as unknown as ResolutionDependencies;
  const service=new SyncResolutionService(deps);
  for(const action of ['accept_proposal','reject_proposal','reapply_proposal'] as const)
    await assert.rejects(service.submit(context,randomUUID(),{operation_id:randomUUID(),expected_version:1,action,reason:'Conferência autorizada exigida'}),fails('PERMISSION_DENIED'));
});
