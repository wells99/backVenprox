import type { CreditEntry,CreditRepository } from '../../../application/src/credit-ports.js';
import { ApplicationError } from '../../../application/src/application-error.js';
import type { BusinessSql } from './business-repository.js';
export function creditRepository(sql:BusinessSql,storeId:string):CreditRepository {
  const decode=(row:Record<string,unknown>)=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,['amount_cents','delta_cents','before_cents','after_cents'].includes(k)?Number(v):v])) as unknown as CreditEntry;
  const rows=async(where:string,values:unknown[])=>{sql.active();return (await sql.all('SELECT * FROM credit_entries WHERE store_id=? '+where,[storeId,...values])).map(decode);};
  return {
    creditEntry:async(id)=>(await rows('AND id=?',[id]))[0],
    creditReversal:async(id)=>(await rows('AND reverses_id=?',[id]))[0],
    creditEntries:(customerId,q)=>rows(`AND customer_id=? ${q.after_at?'AND (occurred_at<? OR (occurred_at=? AND id<?))':''} ORDER BY occurred_at DESC,id DESC LIMIT ?`,[customerId,...(q.after_at?[q.after_at,q.after_at,q.after_id]:[]),q.limit+1]),
    creditBalance:async(customerId)=>{
      sql.active();const row=(await sql.all('SELECT CAST(COALESCE(SUM(delta_cents),0) AS CHAR) AS balance,COUNT(*) AS version FROM credit_entries WHERE store_id=? AND customer_id=?',[storeId,customerId]))[0]!;
      const sum=BigInt(String(row.balance));
      if(sum>BigInt(Number.MAX_SAFE_INTEGER)||sum<BigInt(-Number.MAX_SAFE_INTEGER))throw new ApplicationError('CREDIT_OUT_OF_RANGE','Saldo fora da faixa segura.','content');
      return {balance_cents:Number(sum),version:Number(row.version)};
    },
    insertCreditEntry:async(entry)=>{sql.active();if(entry.store_id!==storeId)throw new ApplicationError('SCOPE_MISMATCH','Loja inválida.','forbidden');const fields=Object.keys(entry);await sql.run(`INSERT INTO credit_entries(${fields.join(',')}) VALUES(${fields.map(()=>'?').join(',')})`,Object.values(entry));},
    creditSync:async(id)=>{sql.active();const row=(await sql.all('SELECT state FROM operation_outbox WHERE store_id=? AND operation_id=?',[storeId,id]))[0];return !row?'received':row.state==='pending'?'pending':'acknowledged';},
  };
}
