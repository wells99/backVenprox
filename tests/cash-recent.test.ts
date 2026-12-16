import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {Value} from 'typebox/value';
import {financialFixture,fails} from './financial-fixture.js';
import {SqliteStore} from '../packages/infrastructure/sqlite/src/store.js';
import {CashMovementQuery,cashCommands} from '../packages/contracts/src/cash.js';
import {cursorId,idCursor} from '../packages/domain/src/cursors.js';

test('movimentos recentes usam instante/ID decrescentes, cursores estáveis e filtros da sessão inteira',async()=>{
 const f=await financialFixture('sqlite','b07');
 try{
  assert.ok(f.store instanceof SqliteStore);
  const database=f.store.database;
  const opened=await f.cash.open(f.context,randomUUID(),{opening_cents:0,business_date:'2026-11-25',time_zone:'America/Sao_Paulo'}),session=opened.session.id;
  const second=randomUUID(),otherDevice=randomUUID(),foreign=randomUUID(),otherStore=randomUUID();
  await f.deps.unitOfWork.run(tx=>tx.business.insertCashSession({id:second,store_id:f.identity.store_id,device_id:f.identity.device_id,operator_id:f.context.user_id,opened_at:'2026-11-24T12:00:00.000Z',business_date:'2026-11-24',time_zone:'America/Sao_Paulo',opening_cents:0,status:'closed',version:1}));
  await f.deps.unitOfWork.run(tx=>tx.business.insertCashSession({id:foreign,store_id:f.identity.store_id,device_id:otherDevice,operator_id:f.context.user_id,opened_at:'2026-11-25T12:00:00.000Z',business_date:'2026-11-25',time_zone:'America/Sao_Paulo',opening_cents:0,status:'open',version:1}));
  const rows=[];
  for(let n=0;n<64;n++){
   const id=randomUUID(),at=new Date(Date.parse('2026-11-25T13:00:00.000Z')+Math.floor(n/3)*1000).toISOString(),kind=n%2?'sale':'supply',method=kind==='sale'&&n%3===0?'pix':'cash';
   const row={id,store_id:f.identity.store_id,session_id:session,device_id:f.identity.device_id,operator_id:f.context.user_id,operation_id:randomUUID(),origin_id:randomUUID(),component_id:randomUUID(),kind,method,amount_cents:n+1,reason:'Cash scope QA',occurred_at:at};
   f.store.database.prepare('INSERT INTO cash_movements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(row));rows.push(row);
  }
  const other={...rows[0]!,id:randomUUID(),origin_id:randomUUID(),component_id:randomUUID(),session_id:second,occurred_at:'2026-11-25T23:00:00.000Z'};f.store.database.prepare('INSERT INTO cash_movements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(other));
  const elsewhere={...other,id:randomUUID(),origin_id:randomUUID(),component_id:randomUUID(),session_id:foreign,device_id:otherDevice};f.store.database.prepare('INSERT INTO cash_movements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(elsewhere));
  const tenant={...other,id:randomUUID(),store_id:otherStore};assert.throws(()=>database.prepare('INSERT INTO cash_movements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(tenant)),/FOREIGN KEY/);
  const sort=(a:{occurred_at:string;id:string},b:{occurred_at:string;id:string})=>b.occurred_at.localeCompare(a.occurred_at)||b.id.localeCompare(a.id);
  const expected=rows.toSorted(sort),recent=await f.cash.movements(f.context,session,{order:'recent',limit:5});
  assert.deepEqual(recent.items.map(row=>row.id),expected.slice(0,5).map(row=>row.id));assert.ok(recent.next_cursor);
  assert.ok(Value.Check(CashMovementQuery,{order:'recent',after:recent.next_cursor,limit:'25'}));assert.ok(Value.Check(cashCommands,{type:'cash.getMovements',request_id:'qa',id:session,query:{order:'recent',limit:5}}));
  const seen=[...recent.items];let after:string|null=recent.next_cursor;
  // A newer movement inserted after page one does not duplicate or shift the older cursor.
  const inserted={...rows[0]!,id:randomUUID(),origin_id:randomUUID(),component_id:randomUUID(),occurred_at:'2026-11-25T20:00:00.000Z'};f.store.database.prepare('INSERT INTO cash_movements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(inserted));
  while(after){const next=await f.cash.movements(f.context,session,{order:'recent',limit:25,after});seen.push(...next.items);after=next.next_cursor;}
  assert.equal(seen.length,65);assert.equal(new Set(seen.map(row=>row.id)).size,65);assert.deepEqual(seen.slice(0,64).map(row=>row.id),expected.map(row=>row.id));assert.ok(seen.every(row=>row.session_id===session&&row.device_id===f.identity.device_id));assert.ok(!seen.some(row=>row.id===inserted.id));
  const filtered=await f.cash.movements(f.context,session,{order:'recent',limit:100,kind:'sale',method:'pix'});assert.deepEqual(filtered.items.map(row=>row.id),expected.filter(row=>row.kind==='sale'&&row.method==='pix').map(row=>row.id));
  assert.equal((await f.cash.movements(f.context,session,{order:'recent',origin_id:rows[20]!.origin_id})).items[0]!.id,rows[20]!.id);
  const legacy=await f.cash.movements(f.context,session,{limit:2});assert.equal(legacy.next_cursor,idCursor(legacy.items[1]!.id));assert.equal(cursorId(legacy.next_cursor!),legacy.items[1]!.id);assert.ok(legacy.items[0]!.id<legacy.items[1]!.id);
  assert.equal((await f.cash.movements(f.context,second,{order:'recent'})).items.length,1);
  await assert.rejects(f.cash.movements(f.context,foreign,{order:'recent'}),fails('CASH_SESSION_NOT_FOUND'));
  await assert.rejects(f.cash.movements({...f.context,store_id:otherStore},session,{order:'recent'}),fails('SCOPE_MISMATCH'));
  await assert.rejects(f.cash.movements(f.context,session,{order:'recent',after:'not-a-cursor'}),fails('INVALID_CURSOR'));
  await assert.rejects(f.cash.movements({...f.context,permissions:[]},session,{order:'recent'}),fails('PERMISSION_DENIED'));
 }finally{await f.close();}
});
