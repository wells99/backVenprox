import type {ChildProcess} from 'node:child_process';

export const localStartupTimeoutMs=120000;
export function waitForLocalService(child:ChildProcess,timeoutMs=localStartupTimeoutMs):Promise<void>{
  return new Promise((resolve,reject)=>{
    const cleanup=()=>{clearTimeout(timer);child.off('message',message);child.off('exit',exit);child.off('error',error);};
    const finish=(failure?:Error)=>{cleanup();if(failure)reject(failure);else resolve();};
    const message=(value:unknown)=>{
      if(!value||typeof value!=='object'||!('type'in value))return;
      if(value.type==='ready')finish();
      else if(value.type==='startup.failed'){
        const code='code'in value&&typeof value.code==='string'&&/^[A-Z][A-Z0-9_]{1,80}$/.test(value.code)?value.code:'LOCAL_STARTUP_FAILED';
        finish(new Error(code));
      }
    };
    const exit=()=>finish(new Error('LOCAL_SERVICE_EXITED_BEFORE_READY'));
    const error=()=>finish(new Error('LOCAL_SERVICE_LAUNCH_FAILED'));
    const timer=setTimeout(()=>finish(new Error('LOCAL_SERVICE_STARTUP_TIMEOUT')),timeoutMs);
    child.on('message',message);child.once('exit',exit);child.once('error',error);
    if(child.exitCode!==null||child.signalCode)exit();
  });
}

// Both normal quit and failed startup must await the owned child. Otherwise an
// error dialog or a supervisor exit can strand the SQLite owner lock.
export async function stopLocalService(child:ChildProcess|undefined,timeoutMs=30000):Promise<void>{
  if(!child||child.exitCode!==null||child.signalCode)return;
  await new Promise<void>((resolve,reject)=>{
    let fallback:ReturnType<typeof setTimeout>|undefined;
    const cleanup=()=>{clearTimeout(timer);clearTimeout(fallback);child.off('exit',exit);};
    const exit=()=>{cleanup();resolve();};
    const timer=setTimeout(()=>{
      // Only this process's child is eligible for this final fallback.
      child.kill();
      fallback=setTimeout(()=>{cleanup();reject(new Error('LOCAL_SERVICE_STOP_FAILED'));},5000);
    },timeoutMs);
    child.once('exit',exit);
    if(child.connected)child.send({type:'shutdown',request_id:'native-shutdown'},()=>{
      // Disconnect is also observable when a shutdown message arrived before
      // the child's module graph finished loading and registered its listeners.
      if(child.connected)child.disconnect();
    });
    else if(child.exitCode!==null||child.signalCode)exit();
  });
}
