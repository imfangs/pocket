import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppLoadDeadline } from '../src/appLoadDeadline.ts';

function clock() {
  let next=0;const timers=new Map();return{timers,
    setTimer(callback,delay){const id=++next;timers.set(id,{callback,delay});return id;},
    clearTimer(id){timers.delete(id);},fire(){const [id,task]=timers.entries().next().value;timers.delete(id);task.callback();}};
}
test('a first module that stays pending has a bounded failure; late completion cannot mount a stale App',async()=>{
 const c=clock();let release,loads=0;
 const result=withAppLoadDeadline(()=>{loads++;return new Promise(resolve=>{release=resolve;});},c);
 const refused=assert.rejects(result,e=>e.name==='TimeoutError');await Promise.resolve();assert.equal(loads,1);c.fire();await refused;
 release({default:'late-app'});await Promise.resolve();assert.equal(c.timers.size,0);assert.equal(loads,1);
});
test('ready module identity and rejection are preserved and both retire the startup deadline',async()=>{
 const c=clock(),module={default:'ready-app'};assert.equal(await withAppLoadDeadline(()=>Promise.resolve(module),c),module);assert.equal(c.timers.size,0);
 const error=new Error('chunk unavailable');await assert.rejects(withAppLoadDeadline(()=>Promise.reject(error),c),e=>e===error);assert.equal(c.timers.size,0);
});
test('synchronous import failures are captured without a second executor or reload',async()=>{
 const c=clock();let calls=0;await assert.rejects(withAppLoadDeadline(()=>{calls++;throw new Error('loader unavailable');},c),/loader unavailable/);assert.equal(calls,1);assert.equal(c.timers.size,0);
});
