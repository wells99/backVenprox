import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export type ReceiptProfile = 'A4' | '80mm' | '58mm';
export type ReceiptJob = { id:string; sale_id:string; profile:ReceiptProfile; state:'dispatching'|'submitted'|'uncertain'; created_at:string; layout_version:1; snapshot_hash:string };
const money = (value: unknown) => new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(Number(value)/100);
const escape = (value: string) => value.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
export function receiptText(sale: Record<string,unknown>): string {
  const lines = ['COMPROVANTE DE VENDA NÃO FISCAL',`Venda: ${String(sale.number)}`,`Identificação: ${String(sale.id)}`,`Terminal: ${String(sale.device_code)}`,`Data: ${new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeStyle:'medium',timeZone:String(sale.time_zone??'America/Sao_Paulo')}).format(new Date(String(sale.local_commit_at)))}`];
  if (sale.reversed) lines.push('VENDA REVERTIDA — consulte a restituição');
  if (sale.customer_name) lines.push(`Cliente: ${String(sale.customer_name)}`);
  lines.push('');
  for (const item of sale.items as Record<string,unknown>[]) lines.push(`${String(item.description)}\n${Number(item.quantity_milli)/1000} x ${money(item.price_cents)} = ${money(item.total_cents)}`);
  lines.push('',`Subtotal: ${money(sale.subtotal_cents)}`,`Descontos: ${money(sale.discount_cents)}`,`TOTAL: ${money(sale.total_cents)}`,'');
  const names: Record<string,string> = {cash:'Dinheiro',credit:'Crédito',debit:'Débito',pix:'Pix'};
  for (const payment of sale.payments as Record<string,unknown>[]) lines.push(`${names[String(payment.method)] ?? 'Pagamento'}: ${money(payment.applied_cents)}`);
  lines.push(`Valor entregue: ${money(sale.tendered_cents)}`,`Troco: ${money(sale.change_cents)}`,'','Pagamento informado manualmente.','Este comprovante não é documento fiscal.');
  return lines.join('\n');
}
export function receiptHtml(text: string, profile: ReceiptProfile): string {
  const width = profile === 'A4' ? '180mm' : profile === '80mm' ? '72mm' : '48mm';
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'"><title>Comprovante não fiscal</title><style>@page{margin:4mm;size:${profile === 'A4' ? 'A4' : profile+' auto'}}body{margin:0;color:#000;background:#fff}pre{font:${profile === 'A4' ? '14px' : '12px'} monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-width:${width}}</style><pre>${escape(text)}</pre></html>`;
}

export class ReceiptJournal {
  private active = new Map<string,Promise<ReceiptJob>>();
  constructor(private readonly directory: string) {}
  async get(id:string): Promise<ReceiptJob | undefined> {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('INVALID_RECEIPT_ID');
    try {const saved = JSON.parse(await readFile(join(this.directory,id+'.json'),'utf8')) as ReceiptJob;return {id:saved.id,sale_id:saved.sale_id,profile:saved.profile,state:saved.state==='dispatching'?'uncertain':saved.state,created_at:saved.created_at,layout_version:saved.layout_version,snapshot_hash:saved.snapshot_hash};}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  }
  print(id:string,saleId:string,profile:ReceiptProfile,text:string,dispatch:(html:string)=>Promise<boolean>):Promise<ReceiptJob> {
    const ongoing=this.active.get(id);if(ongoing)return ongoing.then(job=>{if(job.sale_id!==saleId||job.profile!==profile)throw new Error('RECEIPT_INTENTION_CONFLICT');return job;});
    const work=this.run(id,saleId,profile,text,dispatch).finally(()=>this.active.delete(id));this.active.set(id,work);return work;
  }
  private async run(id:string,saleId:string,profile:ReceiptProfile,text:string,dispatch:(html:string)=>Promise<boolean>):Promise<ReceiptJob> {
    const existing=await this.get(id);
    if(existing){if(existing.sale_id!==saleId||existing.profile!==profile)throw new Error('RECEIPT_INTENTION_CONFLICT');return existing;}
    await mkdir(this.directory,{recursive:true,mode:0o700});
    const job:ReceiptJob={id,sale_id:saleId,profile,state:'dispatching',created_at:new Date().toISOString(),layout_version:1,snapshot_hash:createHash('sha256').update(text).digest('hex')};
    // Persist before showing the driver dialog. Restart never automatically repeats physical printing.
    await writeFile(join(this.directory,id+'.json'),JSON.stringify({...job,text}),{flag:'wx',mode:0o600});
    try {job.state=await dispatch(receiptHtml(text,profile))?'submitted':'uncertain';} catch {job.state='uncertain';}
    const temporary=join(this.directory,id+'.tmp');await writeFile(temporary,JSON.stringify({...job,text}),{mode:0o600});await rename(temporary,join(this.directory,id+'.json'));
    return job;
  }
}
