import type Database from 'better-sqlite3';
import type { SettingsRequest, SettingsRequests } from '../../../application/src/business-ports.js';

// Read-only projection. Transport receipts and resolution outcomes describe
// different facts; an accepted outcome overrides a stale raw proposal status.
export function settingsRequests(db:Database.Database,storeId:string,deviceId:string):SettingsRequests {
  const rows=db.prepare(`SELECT p.intention_id,p.base_version,p.status AS proposal_status,p.proposal_json,
    o.state AS source_state,CAST(o.device_seq AS TEXT) AS device_seq,s.state AS delivery_state,s.last_code,
    c.code AS conflict_code,r.outcome,r.resolution_id
    FROM catalog_proposals p
    LEFT JOIN operation_outbox o ON o.operation_id=p.intention_id AND o.store_id=p.store_id AND o.device_id=?
    LEFT JOIN sync_outbox s ON s.operation_id=o.operation_id AND s.store_id=o.store_id AND s.device_id=o.device_id
    LEFT JOIN sync_catalog_conflicts c ON c.operation_id=p.intention_id
    LEFT JOIN sync_proposal_outcomes r ON r.operation_id=p.intention_id
    WHERE p.store_id=? AND p.entity_type='settings' AND p.entity_id=?
    ORDER BY o.device_seq DESC,p.intention_id LIMIT 101`).all(deviceId,storeId,storeId) as {
      intention_id:string;base_version:number;proposal_status:string;proposal_json:string;source_state:string|null;
      device_seq:string|null;delivery_state:string|null;last_code:string|null;conflict_code:string|null;outcome:string|null;resolution_id:string|null;
    }[];
  return {has_more:rows.length>100,items:rows.slice(0,100).map(row=>{
    const delivery=row.delivery_state??row.source_state??'unknown';
    const code=row.conflict_code??(row.proposal_status==='conflict'?'CATALOG_VERSION_CONFLICT':null);
    const state:SettingsRequest['state']=row.outcome==='accepted'?'confirmed':row.outcome==='rejected'?'rejected'
      :code||['blocked','conflict'].includes(delivery)?'conflict'
      :row.source_state==='acknowledged'||delivery==='acknowledged'?'awaiting_confirmation'
      :['pending','sending','retry_wait'].includes(delivery)?'awaiting_send':'unknown';
    const policy=(JSON.parse(row.proposal_json) as {stock_policy?:unknown}).stock_policy;
    return {intention_id:row.intention_id,base_version:row.base_version,requested_policy:policy==='permissive'||policy==='require_stock'?policy:null,
      state,delivery_state:delivery,device_seq:row.device_seq,code:state==='confirmed'||state==='rejected'?null:code??row.last_code,resolution_id:row.resolution_id};
  })};
}
