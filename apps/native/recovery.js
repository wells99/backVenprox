let recovery;
const $=id=>document.getElementById(id);
async function run(work,message='Preparando ou verificando os dados. Aguarde…'){
  document.querySelectorAll('button').forEach(b=>b.disabled=true);$('status').dataset.error='false';$('status').textContent=message;
  try{const result=await work();if(!result.ok)throw Error(result.message);$('status').textContent='';return result;}catch(error){$('status').dataset.error='true';$('status').textContent=error.message;return undefined;}finally{document.querySelectorAll('button').forEach(b=>b.disabled=false);}
}
function show(value){
  if(!value)return;recovery=value;
  if(value.status==='activated'){
    $('file-step').hidden=true;$('review-step').hidden=true;$('done-step').hidden=false;
    const summary=value.result?.summary??value.info.summary;
    $('done-summary').textContent=`Cópia de ${new Date(value.info.created_at).toLocaleString('pt-BR')}. ${summary.counts.sales??0} vendas preservadas e ${summary.pending} operações pendentes de envio.`;
    return;
  }
  $('file-step').hidden=value.status!=='validated';$('review-step').hidden=false;
  $('summary').replaceChildren();
  const entries=[['Cópia criada em',new Date(value.info.created_at).toLocaleString('pt-BR')],['Servidor da loja',value.info.origin],['Identificação da loja',value.info.summary.store_id],['Identificação do terminal',value.info.summary.device_id],['Vendas salvas',String(value.info.summary.counts.sales??0)],['Operações pendentes na cópia',String(value.info.summary.pending)]];
  for(const [label,text]of entries){const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=text;$('summary').append(dt,dd);}
  $('phase').textContent=value.status==='validated'?'A cópia passou na validação. A instalação atual será preservada.':'Uma recuperação anterior foi interrompida. Entre novamente para continuar a mesma recuperação.';
}
$('select').addEventListener('click',async()=>{const result=await run(()=>window.venproxRecovery.command({type:'select'}));if(result&&!result.canceled){$('file-name').textContent=result.file_name;$('file-password').focus();}});
$('inspect').addEventListener('submit',async event=>{event.preventDefault();const result=await run(()=>window.venproxRecovery.command({type:'inspect',password:$('file-password').value}));$('file-password').value='';if(result)show(result.recovery);});
$('activate').addEventListener('submit',async event=>{event.preventDefault();if(!recovery)return;const result=await run(()=>window.venproxRecovery.command({type:'activate',stage_id:recovery.stage_id,login:$('login').value.trim(),password:$('login-password').value,confirm:$('confirm').checked}),'Conectando ao servidor e recuperando os dados. A primeira conexão pode levar cerca de 2 minutos. Aguarde…');$('login-password').value='';if(result)show(result.recovery);});
$('finish').addEventListener('click',()=>run(()=>window.venproxRecovery.command({type:'finish'})));
void run(()=>window.venproxRecovery.command({type:'resume'})).then(result=>{if(result)show(result.recovery);});
