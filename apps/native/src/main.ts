import { boundRecoveryHandler } from '../../../packages/infrastructure/native/src/recovery-boundary.js';
import { recoveryCommands } from '../../../packages/contracts/src/recovery.js';
import { app,BrowserWindow,dialog,ipcMain,Menu } from 'electron';
import { fork,type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {appendFileSync,mkdirSync} from 'node:fs';
import { provisionTerminal, provisionFromCode } from '../../../packages/infrastructure/native/src/terminal-setup.js';
import { ReceiptJournal, receiptText, type ReceiptProfile } from '../../../packages/infrastructure/native/src/receipt-journal.js';
import { receiptCommands, ReceiptPreviewResponse, ReceiptJobResponse } from '../../../packages/contracts/src/receipts.js';
import { Value } from 'typebox/value';
import { boundIdentityHandler } from '../../../packages/infrastructure/native/src/identity-boundary.js';
import { boundBusinessHandler } from '../../../packages/infrastructure/native/src/business-boundary.js';
import { boundSyncHandler } from '../../../packages/infrastructure/native/src/sync-boundary.js';
import { boundReadHandler } from '../../../packages/infrastructure/native/src/read-boundary.js';
import { authIpcCommands } from '../../../packages/contracts/src/auth.js';
import { businessIpcCommands } from '../../../packages/contracts/src/catalog-stock.js';
import { localSyncCommands } from '../../../packages/contracts/src/local-sync.js';
import { readCommands } from '../../../packages/contracts/src/reads.js';
import { errorResponse,withinPayloadLimits } from '../../../packages/contracts/src/common.js';
import { ApplicationError } from '../../../packages/application/src/application-error.js';
import { nativeLoginCommands } from '../../../packages/contracts/src/native-login.js';
import { LoginPreferences, apiWarmup } from '../../../packages/infrastructure/native/src/login-preferences.js';
import { windowsSecretProtector } from '../../../packages/infrastructure/native/src/dpapi.js';
const pending=new Map<string,{resolve:(value:unknown)=>void;timer:ReturnType<typeof setTimeout>}>();
let child:ChildProcess|undefined,stopping=false,closed=false;
const startupLog=resolve(process.env.LOCALAPPDATA??process.env.APPDATA??'.','Venprox','logs','startup.log');
function reportStartupFailure(error:unknown){
 const detail=error instanceof Error?error.stack??`${error.name}: ${error.message}`:String(error);
 try{mkdirSync(dirname(startupLog),{recursive:true});appendFileSync(startupLog,`${new Date().toISOString()} ${detail}\n`,'utf8');}catch{}
 try{dialog.showErrorBox('Não foi possível abrir o Venprox',`O aplicativo encontrou um erro ao iniciar. A configuração e os dados foram preservados. Consulte o registro em:\n${startupLog}`);}catch{}
}
function stopped(){for(const [id,p]of pending){clearTimeout(p.timer);p.resolve(errorResponse('LOCAL_SERVICE_UNAVAILABLE','Serviço local indisponível; a intenção foi preservada.',id,[],true));}pending.clear();}
async function close(){if(closed||stopping)return;stopping=true;try{if(child?.connected){const exited=once(child,'exit');child.send({type:'shutdown',request_id:randomUUID()});await Promise.race([exited,new Promise<void>((r)=>setTimeout(r,12000))]);if(child.exitCode===null)child.kill();}}finally{stopped();closed=true;app.quit();}}
async function start(){try{
 app.setName('Venprox');app.setAppUserModelId('Venprox.Desktop');const profile=process.env.VENPROX_UI_DATA_DIRECTORY??resolve(process.env.LOCALAPPDATA??app.getPath('appData'),'Venprox','interface');mkdirSync(profile,{recursive:true});app.setPath('userData',profile);if(!app.requestSingleInstanceLock()){app.quit();return;}app.on('second-instance',()=>{const existing=BrowserWindow.getAllWindows()[0];if(existing){if(existing.isMinimized())existing.restore();if(process.env.VENPROX_QA_HIDDEN!=='true')existing.show();existing.focus();}});
 await app.whenReady();
 Menu.setApplicationMenu(null);
 const warmup=apiWarmup(process.env.AUTH_API_ORIGIN);warmup();
 const remembered=new LoginPreferences(resolve(profile,'remembered-login.bin'),windowsSecretProtector(`venprox-remember-v1:${process.env.STORE_ID}:${process.env.DEVICE_ID}:${process.env.AUTH_API_ORIGIN}`));
 const node=process.env.VENPROX_NODE_PATH;if(!node)throw new Error('NODE_RUNTIME_REQUIRED');
 if(process.env.VENPROX_NEEDS_SETUP==='true'){
  const entry=pathToFileURL(resolve('apps/native/setup.html')).href;
  const setup=new BrowserWindow({icon:resolve('assets/venprox.ico'),width:800,height:780,show:process.env.VENPROX_QA_HIDDEN!=='true',webPreferences:{preload:resolve('apps/native/setup-preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true}});
  setup.webContents.setWindowOpenHandler(()=>({action:'deny'}));setup.webContents.on('will-navigate',event=>event.preventDefault());setup.webContents.session.setPermissionRequestHandler((_w,_p,callback)=>callback(false));
  let configuring=false;
  ipcMain.handle('venprox:setup',async(event,value:unknown)=>{
   if(event.sender.id!==setup.webContents.id||event.senderFrame!==event.sender.mainFrame||event.senderFrame?.url!==entry||configuring)return {ok:false,message:'Solicitação inválida ou preparação em andamento.'};
   configuring=true;
   try{const prepare=value&&typeof value==='object'&&'code'in value?provisionFromCode:provisionTerminal;await prepare({base:resolve(process.env.LOCALAPPDATA??app.getPath('appData'),'Venprox'),node,maintenance:resolve('dist/apps/maintenance/src/main.js')},value);if(process.env.VENPROX_QA_HIDDEN!=='true')setTimeout(()=>{app.releaseSingleInstanceLock();app.relaunch();app.exit(0);},500);return {ok:true};}
   catch{return {ok:false,message:'Confira o código de ativação e a conexão com a internet. Uma preparação interrompida só pode continuar com os mesmos dados. Se já existe configuração ou o erro persistir, procure suporte; os arquivos foram preservados.'};}
   finally{configuring=false;}
  });
  await setup.loadURL(entry);setup.on('closed',()=>app.quit());return;
 }
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('MYSQL_')&&!['AUTH_INSTALLATION_TOKEN','AUTH_SIGNING_KEY_FILE','AUTH_SIGNING_KEY_PEM','AUTH_FINGERPRINT_KEY','AUTH_ENABLED','ELECTRON_RUN_AS_NODE','VENPROX_NODE_PATH'].includes(key)));
 child=fork(resolve('dist/apps/local-service/src/main.js'),[],{execPath:node,execArgv:['--use-system-ca'],env,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
 child.on('message',(value:unknown)=>{if(!value||typeof value!=='object')return;const r=value as {meta?:{request_id?:string};error?:{request_id?:string}};const id=r.meta?.request_id??r.error?.request_id;if(!id)return;const p=pending.get(id);if(p){clearTimeout(p.timer);pending.delete(id);p.resolve(value);}});child.once('exit',stopped);
 const [ready]=await once(child,'message',{signal:AbortSignal.timeout(15000)});if(ready.type!=='ready')throw new Error('LOCAL_STARTUP_FAILED');
 const entry=pathToFileURL(resolve('../front-Venprox/dist/index.html')).href;
 const window=new BrowserWindow({icon:resolve('assets/venprox.ico'),width:1360,height:900,minWidth:1000,minHeight:700,show:process.env.VENPROX_QA_HIDDEN!=='true',backgroundColor:'#f7faf7',webPreferences:{preload:resolve('apps/native/preload.cjs'),offscreen:process.env.VENPROX_QA_HIDDEN==='true',backgroundThrottling:process.env.VENPROX_QA_HIDDEN!=='true',contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true,webviewTag:false}});
 window.webContents.setWindowOpenHandler(()=>({action:'deny'}));window.webContents.on('will-navigate',(event,url)=>{const target=new URL(url);target.hash='';if(target.href!==entry)event.preventDefault();});window.webContents.on('will-attach-webview',(event)=>event.preventDefault());window.webContents.session.setPermissionRequestHandler((_webContents,_permission,callback)=>callback(false));
 window.webContents.session.webRequest.onHeadersReceived((details,callback)=>{if(!details.url.startsWith('file:')){callback({responseHeaders:details.responseHeaders??{}});return;}callback({responseHeaders:{...details.responseHeaders,'Content-Security-Policy':["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'"]}});});
 const dispatch=(command:unknown)=>new Promise<unknown>((done)=>{const id=(command as {request_id:string}).request_id;if(!child?.connected){done(errorResponse('LOCAL_SERVICE_UNAVAILABLE','Serviço local indisponível.',id,[],true));return;}const timer=setTimeout(()=>{pending.delete(id);done(errorResponse('LOCAL_RESPONSE_UNCERTAIN','Resposta ainda não confirmada. Preserve a intenção e consulte o resultado.',id,[],true));},/^(?:auth|device)\./.test((command as {type?:string}).type??'')?90000:20000);pending.set(id,{resolve:done,timer});child.send(command as object);});
 const auth=boundIdentityHandler(window.webContents.id,entry,dispatch),business=boundBusinessHandler(window.webContents.id,entry,dispatch),sync=boundSyncHandler(window.webContents.id,entry,dispatch),reads=boundReadHandler(window.webContents.id,entry,dispatch),recovery=boundRecoveryHandler(window.webContents.id,entry,dispatch);
 const receiptJournal=new ReceiptJournal(resolve(dirname(process.env.LOCAL_DATABASE_PATH!),'receipt-jobs'));
 let printing=false;
 const printReceipt=async(html:string):Promise<boolean>=>{
  if(printing)throw new Error('PRINT_BUSY');printing=true;
  const paper=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true}});
  paper.webContents.setWindowOpenHandler(()=>({action:'deny'}));paper.webContents.on('will-navigate',event=>event.preventDefault());
  try{await paper.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html));return await new Promise<boolean>(done=>{const timer=setTimeout(()=>done(false),120000);paper.webContents.print({silent:false,printBackground:false},success=>{clearTimeout(timer);done(success);});});}
  finally{paper.destroy();printing=false;}
 };
 const receiptCommand=async(sender:Parameters<typeof reads>[0],command:Record<string,unknown>,id:string)=>{
  const response=await reads(sender,{type:'query.sale',request_id:id,id:command.sale_id}) as {data?:{sale:Record<string,unknown>};error?:unknown};
  if(response.error||!response.data?.sale)return response;
  const sale=response.data.sale;
  if(command.type==='receipts.getPreview')return {data:{text:receiptText(sale)},meta:{request_id:id}};
  if(command.type==='receipts.getJob'){const job=await receiptJournal.get(String(command.intention_id));if(job&&job.sale_id!==command.sale_id)throw new Error('RECEIPT_SCOPE_MISMATCH');return {data:{job:job??null},meta:{request_id:id}};}
  if(printing)throw new ApplicationError('PRINT_BUSY','Há outra impressão em andamento.','conflict');
  const job=await receiptJournal.print(String(command.intention_id),String(command.sale_id),command.profile as ReceiptProfile,receiptText(sale),printReceipt);
  return {data:{job},meta:{request_id:id}};
 };
 ipcMain.handle('venprox:command',async(event,value:unknown)=>{const id=randomUUID();try{if(!value||typeof value!=='object'||!withinPayloadLimits(value))throw new ApplicationError('INVALID_COMMAND','Comando inválido.','content');const command={...value,request_id:id},sender={webContentsId:event.sender.id,mainFrame:event.senderFrame===event.sender.mainFrame,frameUrl:event.senderFrame?.url??''};if(Value.Check(nativeLoginCommands,command)){
 const frame=new URL(event.senderFrame?.url??'about:blank');frame.hash='';const expected=new URL(entry);expected.hash='';
 if(event.sender.id!==window.webContents.id||event.senderFrame!==event.sender.mainFrame||frame.href!==expected.href)throw new ApplicationError('IPC_ORIGIN_REJECTED','Origem inválida.','forbidden');
 let data:unknown;
 if(command.type==='auth.warmup'){warmup();data={ok:true};}
 else if(command.type==='auth.getRemembered')data=await remembered.get();
 else if(command.type==='auth.saveRemembered'){if(command.remember){const checked=await dispatch({type:'auth.getContext',request_id:randomUUID()}) as {data?:{context?:{user_id:string}},error?:unknown};if(!checked.data?.context||checked.error)throw new ApplicationError('AUTHENTICATION_REQUIRED','Entre antes de lembrar as credenciais.','unauthenticated');await remembered.save({login:command.login,password:command.password});}else await remembered.save(null);data={ok:true};}
 return {data,meta:{request_id:id}};
 }if(Value.Check(receiptCommands,command)){const result=await receiptCommand(sender,command,id);if('error' in result&&result.error)return result;if(!Value.Check(command.type==='receipts.getPreview'?ReceiptPreviewResponse:ReceiptJobResponse,result))throw new ApplicationError('CONTRACT_INVALID','Resposta inválida.','unavailable');return result;}if(Value.Check(authIpcCommands,command))return await auth(sender,command);if(Value.Check(businessIpcCommands,command))return await business(sender,command);if(Value.Check(localSyncCommands,command))return await sync(sender,command);if(Value.Check(readCommands,command))return await reads(sender,command);if(Value.Check(recoveryCommands,command))return await recovery(sender,command);throw new ApplicationError('INVALID_COMMAND','Comando inválido.','content');}catch(error){return errorResponse(error instanceof ApplicationError?error.code:'IPC_UNAVAILABLE','Não foi possível concluir o comando.',id,[],false);}});
 await window.loadURL(entry);if(process.env.VENPROX_QA_HIDDEN!=='true'){window.show();window.focus();}window.on('closed',()=>{void close();});app.on('before-quit',(event)=>{if(!closed){event.preventDefault();void close();}});
}catch(error){stopped();if(child?.connected)child.send({type:'shutdown',request_id:randomUUID()});reportStartupFailure(error);app.exit(1);}}
const startup=start();
// The development launcher owns this optional IPC channel. Finish boot before
// closing so its interruption cannot strand the SQLite writer lock mid-startup.
if(process.connected)process.once('disconnect',()=>{void startup.then(close);});
process.on('message',(value:unknown)=>{if(value&&typeof value==='object'&&'type' in value&&value.type==='venprox.launcher.shutdown')void startup.then(close);});
