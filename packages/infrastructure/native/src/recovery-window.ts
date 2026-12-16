import {BrowserWindow,ipcMain,dialog,app} from 'electron';
import {Type} from 'typebox';
import {Value} from 'typebox/value';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {PortableRecoveryCoordinator} from '../../sqlite/src/portable-coordinator.js';
import {windowsSecretProtector} from './dpapi.js';
import {ApplicationError} from '../../../application/src/application-error.js';
import {withinPayloadLimits} from '../../../contracts/src/common.js';

const closed={additionalProperties:false};
const commands=Type.Union([
  Type.Object({type:Type.Union([Type.Literal('select'),Type.Literal('resume'),Type.Literal('finish')])},closed),
  Type.Object({type:Type.Literal('inspect'),password:Type.String({minLength:12,maxLength:128})},closed),
  Type.Object({type:Type.Literal('activate'),stage_id:Type.String({pattern:'^[a-f0-9-]{36}$'}),login:Type.String({minLength:1,maxLength:100}),password:Type.String({minLength:1,maxLength:128}),confirm:Type.Literal(true)},closed),
]);
export class PortableRecoveryWindow {
  readonly coordinator:PortableRecoveryCoordinator;
  private window:BrowserWindow|undefined;
  private selected:string|undefined;
  private busy=false;
  private stopped=false;
  private quitting=false;
  constructor(readonly options:{base:string;config:string;stop:()=>Promise<void>;restart:()=>void;hidden?:boolean}){
    app.on('before-quit',()=>{this.quitting=true;});
    this.coordinator=new PortableRecoveryCoordinator({base:options.base,config:options.config,protector:(store,device)=>windowsSecretProtector(`venprox-auth-v1:${store}:${device}`),stop:async()=>{await options.stop();this.stopped=true;}});
    ipcMain.handle('venprox:portable-recovery',async(event,value:unknown)=>{
      const window=this.window,entry=pathToFileURL(resolve('apps/native/recovery.html')).href;
      if(!window||event.sender.id!==window.webContents.id||event.senderFrame!==event.sender.mainFrame||event.senderFrame?.url!==entry||!withinPayloadLimits(value)||!Value.Check(commands,value))return {ok:false,message:'Solicitação de recuperação inválida.'};
      if(this.busy)return {ok:false,message:'Aguarde a etapa em andamento.'};this.busy=true;
      try{
        if(value.type==='select'){
          const choice=await dialog.showOpenDialog(window,{title:'Selecionar cópia de recuperação',properties:['openFile'],filters:[{name:'Backup Venprox',extensions:['venproxbackup']}]});
          if(choice.canceled)return {ok:true,canceled:true};this.selected=choice.filePaths[0];
          return {ok:true,file_name:this.selected?.split(/[\\/]/).at(-1)};
        }
        if(value.type==='resume')return {ok:true,recovery:await this.coordinator.resume()};
        if(value.type==='inspect'){
          if(!this.selected)return {ok:false,message:'Selecione o arquivo de recuperação.'};
          return {ok:true,recovery:await this.coordinator.inspect(this.selected,value.password)};
        }
        if(value.type==='activate')return {ok:true,recovery:await this.coordinator.activate(value.stage_id,value.login,value.password)};
        const pending=await this.coordinator.pending();if(pending?.status!=='activated')return {ok:false,message:'Conclua a recuperação antes de reabrir o aplicativo.'};
        setTimeout(options.restart,200);return {ok:true};
      }catch(error){
        return {ok:false,code:error instanceof ApplicationError?error.code:'RECOVERY_UNAVAILABLE',message:error instanceof ApplicationError?error.message:'Não foi possível concluir esta etapa. Os dados e a cópia foram preservados; tente novamente ou solicite suporte.'};
      }finally{this.busy=false;}
    });
  }
  async open(parent?:BrowserWindow){
    if(this.window){this.window.focus();return;}
    const window=new BrowserWindow({title:'Recuperar dados — Venprox',width:850,height:850,minWidth:700,minHeight:650,show:!this.options.hidden,...(parent?{parent,modal:true}:{}),webPreferences:{preload:resolve('apps/native/recovery-preload.cjs'),offscreen:this.options.hidden===true,backgroundThrottling:this.options.hidden!==true,contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true}});
    this.window=window;
    window.on('close',event=>{if(this.busy&&!this.quitting)event.preventDefault();});
    window.webContents.setWindowOpenHandler(()=>({action:'deny'}));window.webContents.on('will-navigate',event=>event.preventDefault());
    window.webContents.session.setPermissionRequestHandler((_w,_p,callback)=>callback(false));
    window.on('closed',()=>{this.window=undefined;if(this.quitting)return;if(this.stopped)this.options.restart();else if(!parent)app.quit();});
    await window.loadFile(resolve('apps/native/recovery.html'));
  }
}
