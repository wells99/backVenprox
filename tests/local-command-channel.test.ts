import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EventEmitter} from 'node:events';
import type {ChildProcess} from 'node:child_process';
import {LocalCommandChannel} from '../packages/infrastructure/native/src/local-command-channel.js';

test('IPC: EPIPE depois da conferência de connected não gera exceção e conserva resultado incerto',async()=>{
  const child=new EventEmitter() as EventEmitter&{connected:boolean;send:(body:unknown,callback:(error:Error|null)=>void)=>void};child.connected=true;
  child.send=(_body,callback)=>{queueMicrotask(()=>{const error=Object.assign(new Error('write EPIPE'),{code:'EPIPE'});callback(error);child.emit('error',error);});};
  const channel=new LocalCommandChannel(child as unknown as ChildProcess);
  child.emit('message',null);child.emit('message','not-a-reply');
  const command=Object.freeze({type:'sales.complete',request_id:'race',intention_id:'same-intention'});
  const result=await channel.dispatch(command) as {error:{code:string;retryable:boolean}};
  assert.equal(result.error.code,'LOCAL_SERVICE_UNAVAILABLE');assert.equal(result.error.retryable,true);assert.equal(command.intention_id,'same-intention');
  child.emit('error',Object.assign(new Error('late EPIPE'),{code:'EPIPE'}));
});
test('IPC: desconexão libera todas as consultas pendentes e rejeita envios tardios sem chamar send',async()=>{
  const child=new EventEmitter() as EventEmitter&{connected:boolean;send:(body:unknown,callback:(error:Error|null)=>void)=>void};child.connected=true;let sends=0;
  child.send=(_body,callback)=>{sends++;callback(null);};
  const channel=new LocalCommandChannel(child as unknown as ChildProcess),pending=channel.dispatch({request_id:'pending'});
  child.emit('disconnect');
  assert.equal((await pending as {error:{retryable:boolean}}).error.retryable,true);
  assert.equal((await channel.dispatch({request_id:'late'}) as {error:{code:string}}).error.code,'LOCAL_SERVICE_UNAVAILABLE');assert.equal(sends,1);
});
