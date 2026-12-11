import { mkdir, readFile, writeFile, access, link, unlink, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export function validateTerminalSetup(value: unknown): { origin: string; storeId: string } {
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'origin,storeId') throw new Error('SETUP_FIELDS_INVALID');
  const { origin, storeId } = value as { origin: unknown; storeId: unknown };
  if (typeof origin !== 'string' || typeof storeId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(storeId)) throw new Error('SETUP_FIELDS_INVALID');
  const url = new URL(origin);
  if (url.origin !== origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname)))) throw new Error('SETUP_ORIGIN_INVALID');
  return { origin, storeId };
}

// Called only by the trusted main process. The renderer never chooses paths or executable arguments.
export async function provisionTerminal(options: { base: string; node: string; maintenance: string; activate?: (deviceId: string) => Promise<void>; invitation?: string }, input: unknown) {
  const request = validateTerminalSetup(input), base = resolve(options.base), configDir = join(base,'config'), config = join(configDir,'local.env');
  await mkdir(configDir,{recursive:true,mode:0o700});
  const lock = await open(join(configDir,'setup.lock'),'wx',0o600);
  try {
    if (await access(config).then(() => true, () => false)) throw new Error('SETUP_ALREADY_CONFIGURED');
    const stateFile = join(configDir,'setup.pending.json');
    let state: { origin: string; storeId: string; deviceId: string };
    try { state = JSON.parse(await readFile(stateFile,'utf8')) as typeof state; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      state = { ...request, deviceId:randomUUID() };
      await writeFile(stateFile,JSON.stringify(state),{flag:'wx',mode:0o600});
    }
    if (state.origin !== request.origin || state.storeId !== request.storeId || !/^[a-f0-9-]{36}$/.test(state.deviceId)) throw new Error('SETUP_PENDING_MISMATCH');
    if(options.activate)await options.activate(state.deviceId);
    const data = join(base,'data',state.deviceId), key = join(base,'keys','backup-'+state.deviceId+'.key');
    await mkdir(data,{recursive:true,mode:0o700});
    const env: NodeJS.ProcessEnv = { SYSTEMROOT:process.env.SYSTEMROOT, PATH:process.env.PATH, LOCALAPPDATA:process.env.LOCALAPPDATA, NODE_ENV:'production', LOG_LEVEL:'info', STORE_ID:state.storeId, DEVICE_ID:state.deviceId, AUTH_API_ORIGIN:state.origin, LOCAL_DATABASE_PATH:join(data,'terminal.db'), LOCAL_SYNC_ENABLED:'true', BACKUP_INTERVAL_HOURS:'24', RECOVERY_KEY_FILE:key, LOCAL_BACKUP_DIRECTORY:join(data,'backups'), LOCAL_RECOVERY_DIRECTORY:join(data,'recovery') };
    const run = (args: string[]) => promisify(execFile)(options.node,['--use-system-ca',options.maintenance,...args],{env,windowsHide:true,timeout:60000,maxBuffer:65536});
    if (!await access(key).then(() => true, () => false)) await run(['init-key']);
    if(await access(env.LOCAL_DATABASE_PATH!).then(()=>true,()=>false))await run(['inspect']);
    else await run(['provision','--new-terminal']);
    if(options.invitation)await promisify(execFile)(options.node,['--use-system-ca',options.maintenance,'enroll'],{env:{...env,AUTH_SETUP_INVITATION:options.invitation},windowsHide:true,timeout:60000,maxBuffer:65536});
    const content = Object.entries(env).filter(([k]) => !['SYSTEMROOT','PATH','LOCALAPPDATA'].includes(k)).map(([k,v]) => `${k}=${JSON.stringify(v)}`).join('\n')+'\n';
    // Node's env parser preserves backslashes inside quotes. Use forward slashes for Windows paths.
    const portable = content.replaceAll('\\\\','/');
    const temporary = join(configDir,'local.env.pending');
    await writeFile(temporary,portable,{mode:0o600});
    await link(temporary,config); // atomic publish, refuses to overwrite an existing installation
    await unlink(temporary);
    await unlink(stateFile);
    return { configured:true, automaticSync:true };
  } finally { await lock.close(); await unlink(join(configDir,'setup.lock')); }
}

export function decodeInstallationCode(input: unknown) {
  if(!input||typeof input!=='object'||Object.keys(input).join(',')!=='code'||!('code' in input)||typeof input.code!=='string'||input.code.length>2048||!/^VPX1\.[A-Za-z0-9_-]+$/.test(input.code))throw new Error('SETUP_CODE_INVALID');
  const value:unknown=JSON.parse(Buffer.from(input.code.slice(5),'base64url').toString('utf8'));
  if(!value||typeof value!=='object')throw new Error('SETUP_CODE_INVALID');
  const code=value as Record<string,unknown>;
  if(code.v!==1||typeof code.token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(code.token)||Object.keys(code).some(key=>!['v','origin','storeId','token','kind'].includes(key))||code.kind!==undefined&&code.kind!=='invitation')throw new Error('SETUP_CODE_INVALID');
  const setup=validateTerminalSetup({origin:code.origin,storeId:code.storeId});
  return {...setup,token:code.token,invitation:code.kind==='invitation'};
}

export async function provisionFromCode(options: {base: string; node: string; maintenance: string}, input: unknown) {
  const code=decodeInstallationCode(input);
  return provisionTerminal({...options,...(code.invitation?{invitation:code.token}:{activate:async(deviceId:string)=>{
    const deadline=Date.now()+240000;
    while(Date.now()<deadline){
      let response:Response;
      try{response=await fetch(code.origin+'/api/installation/activate',{method:'POST',redirect:'error',headers:{'content-type':'application/json',origin:code.origin,'x-venprox-setup-protocol':'2'},body:JSON.stringify({store_id:code.storeId,token:code.token,installation_id:deviceId}),signal:AbortSignal.timeout(20000)});}
      catch{await new Promise(resolve=>setTimeout(resolve,2000));continue;}
      if([502,503,504].includes(response.status)){await new Promise(resolve=>setTimeout(resolve,2000));continue;}
      if(!response.ok)throw new Error('SETUP_ACTIVATION_REJECTED');
      let data:unknown;try{data=await response.json();}catch{await new Promise(resolve=>setTimeout(resolve,2000));continue;}
      if(!data||typeof data!=='object'||!('origin'in data)||data.origin!==code.origin||!('storeId'in data)||data.storeId!==code.storeId)throw new Error('SETUP_ACTIVATION_RESPONSE_INVALID');
      if(response.status===202&&'preparing'in data&&data.preparing===true){await new Promise(resolve=>setTimeout(resolve,2000));continue;}
      if(response.status===200&&'ok'in data&&data.ok===true)return;
      throw new Error('SETUP_ACTIVATION_RESPONSE_INVALID');
    }
    throw new Error('SETUP_ACTIVATION_TIMEOUT');
  }})},{origin:code.origin,storeId:code.storeId});
}
