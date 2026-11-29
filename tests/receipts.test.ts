import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { receiptText, receiptHtml, ReceiptJournal } from '../packages/infrastructure/native/src/receipt-journal.js';
test('comprovante usa snapshots/avulsos, totais e pagamentos; escapa conteúdo sem scripts', () => {
  const sale={id:randomUUID(),number:'CX01-1',device_code:'CX01',local_commit_at:'2026-11-26T13:00:00Z',reversed:true,items:[{description:'Avulso <script>alert(1)</script>',quantity_milli:2000,price_cents:200,total_cents:350}],payments:[{method:'cash',applied_cents:350}],subtotal_cents:400,discount_cents:50,total_cents:350,tendered_cents:500,change_cents:150};
  const text=receiptText(sale),html=receiptHtml(text,'58mm');
  assert.match(text,/NÃO FISCAL/); assert.match(text,/VENDA REVERTIDA/);assert.match(text,/Troco: R\$\s1,50/);
  assert.ok(html.includes('&lt;script&gt;'));assert.ok(!html.includes('<script>'));assert.match(html,/max-width:48mm/);
});
test('impressão persistida, reenvio concorrente não duplica, falha/reinício incertos e nova via explícita', async () => {
  const root=await mkdtemp(join(tmpdir(),'venprox-receipts-')),journal=new ReceiptJournal(root),sale=randomUUID(),id=randomUUID();let prints=0;
  try {
    const dispatch=async()=>{prints++;return true;};
    const results=await Promise.all([journal.print(id,sale,'A4','snapshot',dispatch),journal.print(id,sale,'A4','snapshot',dispatch)]);
    assert.equal(prints,1);assert.equal(results[0]!.state,'submitted');
    const restarted=new ReceiptJournal(root);await restarted.print(id,sale,'A4','snapshot',dispatch);assert.equal(prints,1);
    await assert.rejects(restarted.print(id,randomUUID(),'A4','snapshot',dispatch));
    const interrupted=randomUUID();await writeFile(join(root,interrupted+'.json'),JSON.stringify({...results[0],id:interrupted,state:'dispatching'}));
    assert.equal((await restarted.print(interrupted,sale,'A4','snapshot',dispatch)).state,'uncertain');assert.equal(prints,1);
    assert.equal((await restarted.print(randomUUID(),sale,'A4','snapshot',async()=>{throw new Error('driver');})).state,'uncertain');
    await restarted.print(randomUUID(),sale,'A4','snapshot',dispatch);assert.equal(prints,2);
  } finally { await rm(root,{recursive:true,force:true}); }
});
