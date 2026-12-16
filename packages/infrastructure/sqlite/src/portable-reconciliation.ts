import Database from 'better-sqlite3';
import type {RecoverySummary} from '../../../application/src/recovery.js';
import type {SyncEnvelope,SyncReceipt} from '../../../application/src/sync-ports.js';
import type {SnapshotManifest,SnapshotPage} from '../../../application/src/publication-ports.js';
import type {RecoveryGateway} from '../../security/src/recovery-gateway.js';
import {syncHashValue,syncEnvelopeHash} from '../../security/src/sync-validation.js';
import {portableFailure} from '../../security/src/portable-backup-format.js';
import {inspectRecoveryDatabase} from './recovery.js';
import type {SecretProtector} from './portable-recovery.js';
import {eventMovementIds} from '../../../domain/src/sync-projection.js';

function importRemoteState(db:Database.Database,identity:RecoverySummary,manifest:SnapshotManifest,pages:SnapshotPage[],history:{envelope:SyncEnvelope;receipt:SyncReceipt}[]){
  if(manifest.store_id!==identity.store_id||manifest.device_id!==identity.device_id||manifest.kind!=='operational'||manifest.pages.length!==pages.length||syncHashValue(pages.map(p=>p.checksum))!==manifest.checksum)portableFailure('RECOVERY_SNAPSHOT_INVALID');
  const records=pages.flatMap((p,index)=>{
    if(p.page!==index||p.checksum!==manifest.pages[index]?.checksum||syncHashValue(p.records)!==p.checksum||p.records.length!==manifest.pages[index]?.records)portableFailure('RECOVERY_SNAPSHOT_INVALID');
    return p.records;
  });
  const tables=['categories','products','product_barcodes','customers','store_settings','stock_balances','cash_sessions','stock_movements','sales','sale_items','sale_payments','sale_reversals','reversal_items','refund_payments','cash_movements','cash_closures','credit_entries','bill_reminders','reminder_occurrences'];
  const counts:Record<string,number>={};for(const r of records)counts[r.table]=(counts[r.table]??0)+1;
  for(const [table,count]of Object.entries(manifest.counts))if((counts[table]??0)!==count)portableFailure('RECOVERY_SNAPSHOT_INVALID');
  db.prepare("UPDATE cash_sessions SET status='closed',open_device=NULL WHERE device_id=?").run(identity.device_id);
  for(const table of tables){
    const columns=db.prepare(`PRAGMA table_info("${table}")`).all() as {name:string;pk:number;notnull:number;dflt_value:unknown}[];
    if(!columns.length)continue;
    const values=records.filter(r=>r.table===table).map(r=>r.value);
    if(table==='cash_sessions')values.sort((a,b)=>Number(a.status==='open')-Number(b.status==='open'));
    for(const source of values){
      if(source.store_id!==identity.store_id)portableFailure('RECOVERY_SCOPE_MISMATCH');
      const value={...source};
      if(table==='cash_sessions'&&source.device_id!==identity.device_id)value.status='closed';
      if(table==='cash_sessions')value.open_device=value.status==='open'?value.device_id:null;
      if(columns.some(c=>c.name==='authorization_context')&&value.authorization_context===undefined)value.authorization_context=JSON.stringify({source:'server_recovery',snapshot_id:manifest.id});
      if(columns.some(c=>c.name==='completion_hash')&&value.completion_hash===undefined)value.completion_hash=syncHashValue(source);
      const present=columns.filter(c=>value[c.name]!==undefined);
      const keys=columns.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name);
      if(!keys.length||keys.some(k=>value[k]===undefined))portableFailure('RECOVERY_SNAPSHOT_INVALID');
      const update=present.filter(c=>!keys.includes(c.name)).map(c=>`"${c.name}"=excluded."${c.name}"`).join(',');
      db.prepare(`INSERT INTO "${table}"(${present.map(c=>`"${c.name}"`).join(',')}) VALUES(${present.map(()=>'?').join(',')}) ON CONFLICT(${keys.map(k=>`"${k}"`).join(',')}) DO ${update?'UPDATE SET '+update:'NOTHING'}`).run(...present.map(c=>{
        const v=value[c.name];return typeof v==='boolean'?Number(v):typeof v==='object'&&v!==null?JSON.stringify(v):v;
      }));
    }
  }
  for(const {envelope:e,receipt}of history){
    db.prepare("INSERT INTO operation_outbox(operation_id,store_id,device_id,device_seq,occurred_at,event_type,payload,authorization_context,state) VALUES(?,?,?,?,?,?,?,?,'acknowledged')").run(e.operation_id,e.store_id,e.device_id,BigInt(e.device_seq),e.occurred_at_device,e.type,JSON.stringify(e.payload),JSON.stringify(e.origin_authorization.context));
    db.prepare("INSERT INTO sync_outbox VALUES(?,?,?,?,?,?,?,'acknowledged',0,NULL,NULL,?)").run(e.operation_id,e.store_id,e.device_id,BigInt(e.device_seq),e.type,JSON.stringify(e),e.payload_hash,JSON.stringify(receipt));
    for(const id of eventMovementIds(e.type,e.payload))db.prepare('INSERT INTO sync_local_movements VALUES(?,?,?) ON CONFLICT DO NOTHING').run(id,e.operation_id,BigInt(e.device_seq));
  }
  // A draft already committed after the backup must not reappear as a new sale.
  db.prepare("UPDATE sale_drafts SET status='completed' WHERE id IN(SELECT id FROM sales)").run();
}

export async function reconcilePortableDatabase(path:string,identity:RecoverySummary,gateway:RecoveryGateway,protector:SecretProtector){
  const db=new Database(path,{fileMustExist:true});db.pragma('foreign_keys=ON');
  try{
    let summary=inspectRecoveryDatabase(db,identity);
    const server=await gateway.state();if(server.store_id!==identity.store_id||server.device_id!==identity.device_id)portableFailure('RECOVERY_SCOPE_MISMATCH');
    const frontier=BigInt(server.received_seq),local=BigInt(summary.local_seq),history:{envelope:SyncEnvelope;receipt:SyncReceipt}[]=[];
    let remoteSnapshot:{manifest:SnapshotManifest;pages:SnapshotPage[]}|undefined;
    if(frontier>local){
      let after=summary.local_seq;
      while(BigInt(after)<frontier){
        const page=await gateway.history(after);if(page.frontier!==server.received_seq||!page.items.length)portableFailure('RECOVERY_HISTORY_GAP');
        for(const item of page.items){const e=item.envelope;
          if(e.store_id!==identity.store_id||e.device_id!==identity.device_id||BigInt(e.device_seq)!==BigInt(after)+1n||BigInt(e.device_seq)>frontier||syncEnvelopeHash(e)!==e.payload_hash||item.receipt.operation_id!==e.operation_id||item.receipt.payload_hash!==e.payload_hash||!['applied','duplicate'].includes(item.receipt.status))portableFailure('RECOVERY_HISTORY_MISMATCH');
          history.push(item);after=e.device_seq;
        }
        if(history.length>100000)portableFailure('RECOVERY_HISTORY_LIMIT');
      }
      remoteSnapshot=await gateway.snapshot();
      if(remoteSnapshot.manifest.device_received_seq!==server.received_seq)portableFailure('RECOVERY_FRONTIER_CHANGED');
    }
    const rows=db.prepare('SELECT o.*,s.envelope_json FROM operation_outbox o LEFT JOIN sync_outbox s ON s.operation_id=o.operation_id ORDER BY o.device_seq').safeIntegers().all() as {operation_id:string;device_seq:bigint;event_type:string;occurred_at:string;payload:string;authorization_context:string;state:string;envelope_json:string|null}[];
    const receipts:{id:string;receipt:SyncReceipt}[]=[];
    for(const row of rows){
      if(BigInt(row.device_seq)>frontier){if(row.state==='acknowledged')portableFailure('REMOTE_ROLLBACK_DETECTED');continue;}
      let envelope:SyncEnvelope;
      if(row.envelope_json)envelope=JSON.parse(row.envelope_json) as SyncEnvelope;
      else{
        const context=JSON.parse(row.authorization_context) as SyncEnvelope['origin_authorization']['context'];
        let signature:string|null=null;
        if(context.authorization_origin==='offline'){
          const proof=db.prepare('SELECT ciphertext FROM sync_origin_proofs WHERE authorization_id=?').get(context.authorization_id) as {ciphertext:string}|undefined;
          if(!proof)portableFailure('ORIGIN_PROOF_REQUIRED');signature=await protector.unprotect(proof.ciphertext);
        }
        envelope={protocol_version:1,payload_version:1,store_id:identity.store_id,device_id:identity.device_id,operation_id:row.operation_id,device_seq:String(row.device_seq),type:row.event_type,occurred_at_device:row.occurred_at,origin_authorization:{context,signature},dependencies:[],payload:JSON.parse(row.payload),payload_hash:''};envelope.payload_hash=syncEnvelopeHash(envelope);
      }
      const receipt=await gateway.receipt(row.operation_id);
      if(receipt.device_id!==identity.device_id||receipt.operation_id!==row.operation_id||receipt.device_seq!==String(row.device_seq)||receipt.payload_hash!==envelope.payload_hash||!['applied','duplicate'].includes(receipt.status)||!receipt.result)portableFailure('RECOVERY_RECEIPT_MISMATCH');
      receipts.push({id:row.operation_id,receipt});
    }
    const newProofs=[];for(const {envelope:e}of history)if(e.origin_authorization.signature)newProofs.push({id:e.origin_authorization.context.authorization_id,ciphertext:await protector.protect(e.origin_authorization.signature)});
    db.exec('BEGIN IMMEDIATE');
    try{
      if(remoteSnapshot)importRemoteState(db,identity,remoteSnapshot.manifest,remoteSnapshot.pages,history);
      for(const p of newProofs)db.prepare('INSERT INTO sync_origin_proofs VALUES(?,?) ON CONFLICT(authorization_id) DO UPDATE SET ciphertext=excluded.ciphertext').run(p.id,p.ciphertext);
      for(const {id,receipt}of receipts){db.prepare("UPDATE operation_outbox SET state='acknowledged' WHERE operation_id=?").run(id);db.prepare("UPDATE sync_outbox SET state='acknowledged',receipt_json=?,next_attempt_at=NULL,last_code=NULL WHERE operation_id=?").run(JSON.stringify(receipt),id);}
      if(frontier>local)db.prepare('UPDATE device_sequences SET sequence_value=? WHERE store_id=? AND device_id=?').run(frontier,identity.store_id,identity.device_id);
      db.prepare("UPDATE sync_runtime SET initialized=0,baseline_seq=?,state='starting',last_code=NULL,enabled=1 WHERE store_id=? AND device_id=?").run(server.received_seq,identity.store_id,identity.device_id);
      db.prepare("UPDATE sync_state SET download_cursor='0' WHERE store_id=? AND device_id=?").run(identity.store_id,identity.device_id);
      db.prepare('DELETE FROM sync_snapshot_pages').run();db.prepare('DELETE FROM sync_snapshot_staging').run();
      summary=inspectRecoveryDatabase(db,identity);db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    return {summary,server_received_seq:server.received_seq,recovered_server_operations:history.length,already_received:receipts.length};
  }finally{db.close();}
}
