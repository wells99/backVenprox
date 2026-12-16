import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises';
import {join,resolve,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {parseEnv} from 'node:util';
import {_electron} from 'playwright-core';
import electron from 'electron';
import Database from 'better-sqlite3';
import {SqliteStore} from '../dist/packages/infrastructure/sqlite/src/store.js';
import {sqliteBusinessUnitOfWork} from '../dist/packages/infrastructure/sqlite/src/business.js';
import {sqliteAuthCache} from '../dist/packages/infrastructure/sqlite/src/auth-cache.js';
import {windowsSecretProtector} from '../dist/packages/infrastructure/native/src/dpapi.js';
import {businessHash} from '../dist/packages/infrastructure/persistence/src/business-repository.js';
import {permissions} from '../dist/packages/domain/src/authorization.js';
import {CashService} from '../dist/packages/application/src/cash-service.js';
import {StockService} from '../dist/packages/application/src/stock-service.js';
import {SalesService} from '../dist/packages/application/src/sales-service.js';
import {generateAuthKeys,createAuthCrypto} from '../dist/packages/infrastructure/security/src/crypto.js';

const base=await mkdtemp(join(tmpdir(),'venprox-sales-stock-qa-')),identity={store_id:randomUUID(),device_id:randomUUID()},user=randomUUID(),dbPath=join(base,'terminal.db');
const bundle=process.env.VENPROX_PACKAGE_DIRECTORY,output=resolve(process.env.VENPROX_NATIVE_EVIDENCE??'artifacts/ajustes-vendas-estoque-native');await mkdir(output,{recursive:true});
const keys=generateAuthKeys(),crypto=createAuthCrypto(keys.privateKey,keys.fingerprintKey);
let application,page,seed;const errors=[],checks=[];
const server=createServer(async(request,response)=>{
 try{
  let raw='';for await(const chunk of request)raw+=chunk;const body=raw?JSON.parse(raw):{};
  const wrap=data=>{response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({data,meta:{request_id:randomUUID()}}));};
  if(request.url==='/api/v1/auth/login'){
   const at=Date.now(),context={...identity,user_id:user,permissions,permissions_version:1,authorization_id:randomUUID(),authorization_origin:'online',authorized_at:new Date(at).toISOString(),expires_at:new Date(at+(body.session_hours??24)*3600000).toISOString()};
   response.setHeader('set-cookie',['venprox_access='+crypto.token()+'; Path=/; HttpOnly','venprox_refresh='+crypto.token()+'; Path=/; HttpOnly']);
   wrap({user:{id:user,login:'qa',name:'Operador QA',role:'admin',active:true,permissions_version:1,version:1},context,csrf_token:crypto.token()});
  }else if(request.url==='/api/v1/auth/offline-grant'){response.writeHead(409,{'content-type':'application/json'});response.end(JSON.stringify({error:{code:'OFFLINE_DISABLED',retryable:false}}));}
  else if(request.url==='/health'){response.writeHead(200,{'content-type':'application/json'});response.end('{}');}
  else{response.writeHead(503,{'content-type':'application/json'});response.end(JSON.stringify({error:{code:'API_UNAVAILABLE',retryable:true}}));}
 }catch{response.writeHead(500);response.end();}
});
const inspect=sql=>{const db=new Database(dbPath,{readonly:true,fileMustExist:true});try{return db.prepare(sql).get();}finally{db.close();}};
const capture=async name=>{const handle=await application.browserWindow(page);const png=await handle.evaluate(async win=>(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString('base64'));await writeFile(join(output,name),Buffer.from(png,'base64'));};
try{
 await new Promise(done=>server.listen(0,'127.0.0.1',done));const origin='http://127.0.0.1:'+server.address().port;
 seed=SqliteStore.open(dbPath,identity,true);await seed.migrate();await seed.provisionIdentity();
 const oldTime=new Date(Date.now()-3*86400000),unitOfWork=sqliteBusinessUnitOfWork(seed),deps={unitOfWork,storeId:identity.store_id,deviceId:identity.device_id,local:true,remoteWritesEnabled:false,clock:{now:()=>oldTime},ids:{generate:randomUUID},hash:businessHash};
 const context={...identity,user_id:user,permissions,permissions_version:1,authorization_id:randomUUID(),authorization_origin:'online',authorized_at:new Date(+oldTime-1000).toISOString(),expires_at:new Date(Date.now()+86400000).toISOString()};
 const printer={...identity,id:randomUUID(),name:'Impressora QA',search_key:'impressora qa',internal_code:'INFO-DEMO-025',code_key:'INFO-DEMO-025',unit:'unit',price_cents:100,cost_cents:null,category_id:null,active:true,version:1,barcodes:['7891234567890']};delete printer.device_id;
 const empty={...printer,id:randomUUID(),name:'Xerox sem saldo QA',search_key:'xerox sem saldo qa',internal_code:'XEROX-QA',code_key:'XEROX-QA',barcodes:[]};
 await unitOfWork.run(async tx=>{await tx.business.saveProduct(printer);await tx.business.saveProduct(empty);const settings=await tx.business.settings();await tx.business.saveSettings({...settings,version:2,stock_policy:'require_stock'});});
 await new StockService(deps).registerEntry(context,randomUUID(),{product_id:printer.id,quantity_milli:3000,unit_cost_cents:null,reason:'Entrada QA'});
 const session=(await new CashService(deps).open(context,randomUUID(),{opening_cents:1000,business_date:new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).format(oldTime),time_zone:'America/Sao_Paulo'})).session;
 const sales=new SalesService(deps,async()=>'CX99'),oldSale=randomUUID();await sales.createDraft(context,randomUUID(),oldSale,{items:[{id:randomUUID(),product_id:printer.id,expected_product_version:1,quantity_milli:1000}],customer_id:null,note:null,discount_cents:0});
 await sales.complete(context,randomUUID(),{sale_id:oldSale,session_id:session.id,expected_draft_version:1,expected_settings_version:2,payments:[{id:randomUUID(),method:'pix',applied_cents:100,tendered_cents:100,change_cents:0}]});
 await sqliteAuthCache(seed,windowsSecretProtector(`venprox-auth-v1:${identity.store_id}:${identity.device_id}`)).saveDevice({...identity,code:'CX99',device_credential:crypto.token(),grant_public_key:crypto.publicKey(),offline_enabled:false});
 await seed.close();seed=undefined;
 const config=join(base,'local.env');await writeFile(config,Object.entries({STORE_ID:identity.store_id,DEVICE_ID:identity.device_id,LOCAL_DATABASE_PATH:dbPath,AUTH_API_ORIGIN:origin,LOCAL_SYNC_ENABLED:'false',NODE_ENV:'test',LOG_LEVEL:'silent'}).map(([key,value])=>key+'='+JSON.stringify(value.replaceAll('\\','/'))).join('\n')+'\n');
 const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(MYSQL_|AUTH_|LOCAL_|VENPROX_|ELECTRON_)/.test(key)));
 application=await _electron.launch({executablePath:bundle?join(bundle,'runtime/electron/Venprox.exe'):electron,args:bundle?[]:[resolve('dist/apps/native/src/main.js')],env:{...clean,...parseEnv(await readFile(config,'utf8')),LOCALAPPDATA:base,VENPROX_LOCAL_ENV:config,VENPROX_NODE_PATH:process.execPath,VENPROX_QA_HIDDEN:'true',VENPROX_UI_DATA_DIRECTORY:join(base,'interface')},timeout:25000});
 page=await application.firstWindow();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));
 await page.getByLabel('Login',{exact:true}).fill('qa');await page.getByLabel('Senha',{exact:true}).fill('QA-only-password!');await page.getByRole('button',{name:'Entrar',exact:true}).click();await page.getByRole('navigation',{name:'Menu principal'}).waitFor();
 await page.getByRole('link',{name:'Estoque',exact:true}).click();await page.getByLabel('Buscar no estoque',{exact:true}).fill('7891234567890');await page.getByRole('cell',{name:'Impressora QA',exact:true}).waitFor();await page.getByRole('cell',{name:'2',exact:true}).first().waitFor();checks.push('pesquisa por barcode e saldo real de 2 unidades via IPC/SQLite');
 await page.getByRole('link',{name:'Vendas',exact:true}).click();await page.getByRole('link',{name:'Nova venda',exact:true}).click();const search=page.getByLabel('Buscar produto',{exact:true});await search.fill('XEROX-QA');await page.getByRole('button',{name:/Xerox sem saldo QA.*XEROX-QA/}).waitFor();await page.getByRole('button',{name:'Adicionar',exact:true}).click();await page.getByRole('button',{name:/Conferir pagamento/}).click();await page.getByRole('button',{name:'Concluir venda — F2',exact:true}).click();await page.getByRole('alert').filter({hasText:'Saldo local insuficiente'}).waitFor();assert.equal(inspect('SELECT COUNT(*) AS n FROM sales').n,1);
 // Upgrade compatibility: the old release retained a definitively rejected
 // completion. Restore that state, then change the visible product.
 await page.evaluate(async sessionId=>{
  const key=Object.keys(localStorage).find(k=>k.endsWith(':intents')),draftKey=Object.keys(localStorage).find(k=>k.endsWith(':draft-ui')),cached=JSON.parse(localStorage.getItem(draftKey));
  const result=await window.venprox['sales.getDraft']({sale_id:cached.id});if(result.error)throw Error(result.error.code);
  localStorage.setItem(key,JSON.stringify([{type:'sales.complete',key:'sale-complete',body:{intention_id:globalThis.crypto.randomUUID(),input:{sale_id:cached.id,session_id:sessionId,expected_draft_version:result.data.draft.version,expected_settings_version:2,payments:[{id:globalThis.crypto.randomUUID(),method:'cash',applied_cents:100,tendered_cents:100,change_cents:0}]}}}]));
 },session.id);
 await page.getByRole('button',{name:'Voltar à venda',exact:true}).click();await page.getByRole('button',{name:'Remover Xerox sem saldo QA',exact:true}).click();await search.fill('INFO-DEMO-025');await page.getByRole('button',{name:/Impressora QA.*INFO-DEMO-025/}).waitFor();await page.getByRole('button',{name:'Adicionar',exact:true}).click();await page.getByRole('button',{name:/Conferir pagamento/}).click();await page.getByRole('button',{name:'Concluir venda — F2',exact:true}).click();await page.getByRole('heading',{name:'Venda feita com sucesso!!',exact:true}).waitFor();assert.equal(inspect('SELECT COUNT(*) AS n FROM sales').n,2);assert.equal(inspect(`SELECT quantity_milli AS q FROM stock_balances WHERE product_id='${printer.id}'`).q,1000);checks.push('recusa sem efeitos, troca por impressora, conclusão real e baixa única de 1 unidade');
 checks.push('tentativa sem saldo persistida pela versão anterior recuperada no primeiro clique, usando os itens atuais');
 await page.getByRole('button',{name:'Voltar ao histórico',exact:true}).click();await page.getByRole('link',{name:'Caixa',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.cash-sales-highlight')?.textContent.includes('2,00'));
 const result=await page.evaluate(async id=>{const r=await window.venprox['query.cashSummary']({id});if(r.error)throw Error(r.error.code);return r.data;},session.id);
 assert.equal(result.today_sales.gross_sales_cents,100);assert.equal(result.today_sales.sale_count,1);assert.equal(result.gross_sales_cents,200);assert.equal(result.expected_by_method.cash,1100);assert.equal(result.expected_by_method.pix,100);assert.equal(result.today_sales.business_date,new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()));
 await capture('caixa-nativo.png');checks.push('contrato query.cashSummary validado no IPC; destaque de R$ 2 da sessão de três dias, distinto do R$ 1 de hoje; Pix separado da gaveta');assert.deepEqual(errors,[]);
 await page.getByRole('button',{name:'Conferir e fechar',exact:true}).click();await page.getByRole('dialog',{name:'Conferência e fechamento'}).waitFor();await page.getByRole('dialog').getByRole('button',{name:'Confirmar',exact:true}).click();await page.getByRole('dialog').waitFor({state:'hidden'});await page.getByRole('heading',{name:'Nenhum caixa aberto neste terminal',exact:true}).waitFor();
 await page.getByRole('button',{name:'Caixas anteriores',exact:true}).click();const historyRow=page.locator('.cash-history tr').filter({has:page.getByRole('button',{name:session.id.slice(0,8),exact:true})});await historyRow.waitFor();
 assert.match(await historyRow.locator('.cash-history-gross').innerText(),/2,00/);assert.match(await historyRow.locator('.cash-history-gross').innerText(),/2 vendas/);assert.match(await historyRow.locator('.cash-history-cash').innerText(),/11,00/);assert.match(await historyRow.innerText(),/Fechado em/);
 await capture('historico-nativo.png');await historyRow.getByRole('button').click();await page.locator('.cash-history-sales').waitFor();assert.match(await page.locator('.cash-history-sales').innerText(),/2,00/);await page.getByRole('heading',{name:'Fechamento preservado',exact:true}).waitFor();await capture('historico-detalhe-nativo.png');
 checks.push('histórico real no IPC: bruto R$ 2 e 2 vendas em destaque, dinheiro R$ 11 secundário, horário de fechamento e bruto também no detalhe');
 const proof={at:new Date().toISOString(),passed:true,packaged:Boolean(bundle),package_directory:bundle??null,scope:'Electron, preload, serviço local, Client e SQLite reais; autenticação HTTP de QA e banco descartável',checks,summary:{today_sales:result.today_sales,gross_sales_cents:result.gross_sales_cents,expected_by_method:result.expected_by_method}};await writeFile(join(output,'native.json'),JSON.stringify(proof,null,2));console.log(JSON.stringify(proof,null,2));
}catch(error){if(page&&!page.isClosed())await capture('falha.png').catch(()=>{});throw error;}
finally{
 await application?.close();await seed?.close();await new Promise(done=>server.close(done));
 assert.equal(await realpath(dirname(base)),await realpath(tmpdir()));assert.ok(basename(base).startsWith('venprox-sales-stock-qa-'));await rm(base,{recursive:true,force:true});
}
