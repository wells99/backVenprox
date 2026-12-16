import type {ChildProcess} from 'node:child_process';
import {errorResponse} from '../../../contracts/src/common.js';

export class LocalCommandChannel {
  private readonly pending=new Map<string,{resolve:(value:unknown)=>void;timer:ReturnType<typeof setTimeout>}>();
  private available=true;
  constructor(readonly child:ChildProcess){
    child.on('message',(value:unknown)=>{
      if(!value||typeof value!=='object')return;
      const message=value as {meta?:{request_id?:string};error?:{request_id?:string}};
      const id=message.meta?.request_id??message.error?.request_id;
      if(id){const entry=this.pending.get(id);if(entry){clearTimeout(entry.timer);this.pending.delete(id);entry.resolve(value);}}
    });
    // Keep the error listener for the entire child lifetime: an async send may
    // fail after `connected` was checked, including EPIPE during shutdown.
    child.on('error',()=>this.close());child.on('disconnect',()=>this.close());child.on('exit',()=>this.close());
  }
  close(){this.available=false;for(const [id,entry]of this.pending){clearTimeout(entry.timer);entry.resolve(this.failure(id));}this.pending.clear();}
  private failure(id:string){return errorResponse('LOCAL_SERVICE_UNAVAILABLE','Serviço local indisponível; a intenção foi preservada.',id,[],true);}
  dispatch(command:{request_id:string;type?:string},timeoutMs=20000):Promise<unknown>{
    const id=command.request_id;
    if(!this.available||!this.child.connected)return Promise.resolve(this.failure(id));
    return new Promise(resolve=>{
      const timer=setTimeout(()=>{this.pending.delete(id);resolve(errorResponse('LOCAL_RESPONSE_UNCERTAIN','Resposta ainda não confirmada. Preserve a intenção e consulte o resultado.',id,[],true));},timeoutMs);
      this.pending.set(id,{resolve,timer});
      const failed=()=>{const entry=this.pending.get(id);if(entry){clearTimeout(entry.timer);this.pending.delete(id);entry.resolve(this.failure(id));}};
      try{this.child.send(command,error=>{if(error)failed();});}catch{failed();}
    });
  }
}
