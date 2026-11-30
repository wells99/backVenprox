import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

type Credentials={login:string;password:string};
export class LoginPreferences {
  private tail:Promise<unknown>=Promise.resolve();
  constructor(private readonly file:string,private readonly protector:{protect(value:string):Promise<string>;unprotect(value:string):Promise<string>}){}
  async get():Promise<{remember:false}|({remember:true}&Credentials)>{
    await this.tail.catch(()=>{});
    try {
      const encrypted=await readFile(this.file,'utf8');
      if(encrypted.length>16384)return {remember:false};
      const value=JSON.parse(await this.protector.unprotect(encrypted)) as Credentials;
      if(typeof value.login!=='string'||!value.login.length||value.login.length>120||typeof value.password!=='string'||!value.password.length||value.password.length>128)return {remember:false};
      return {remember:true,login:value.login,password:value.password};
    }catch{return {remember:false};}
  }
  save(value:Credentials|null):Promise<void>{
    const work=this.tail.catch(()=>{}).then(async()=>{
      if(!value){await unlink(this.file).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='ENOENT')throw error});return;}
      const encrypted=await this.protector.protect(JSON.stringify(value));
      const temporary=this.file+'.'+randomUUID()+'.tmp';
      try{await writeFile(temporary,encrypted,{flag:'wx',mode:0o600});await rename(temporary,this.file);}
      finally{await unlink(temporary).catch(()=>{});}
    });this.tail=work;return work;
  }
}

export function apiWarmup(origin:string|undefined,request:typeof fetch=fetch){
  let inFlight:Promise<void>|undefined;
  let lastStarted=0;
  return ()=>{
    if(inFlight||Date.now()-lastStarted<30000)return;
    let url:URL;
    try{url=new URL(origin??'');if(url.origin!==origin||!(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))return;}catch{return;}
    lastStarted=Date.now();
    inFlight=request(new URL('/health',url),{method:'GET',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(60000)})
      .then(response=>response.body?.cancel()).then(()=>{}).catch(()=>{}).finally(()=>{inFlight=undefined});
  };
}
