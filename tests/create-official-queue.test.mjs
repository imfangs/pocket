import './helpers/block-native-open.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeApp } from '../server/index.mjs';

const threadId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const newInput=()=>({requestId:randomUUID(),locationId:'fixture',initialQuery:'First native message.'});
const baseline={anchors:[],atStart:true};
async function fixture(t, enabled=true) {
  const directory=mkdtempSync(join(tmpdir(),'pocket-native-first-'));
  let app,base,headers,present=false;
  const state={creates:0,opens:[],legacy:[],calls:[],queueId:randomUUID(),turnId:randomUUID(),checked:'native_queued'};
  const source=()=>({threads:present?[{id:threadId,cwd:directory,title:'Synthetic created chat',archived:false}]:[],projects:[],sourceInfo:{}});
  async function start(flag) {
    app=makeApp({dataDir:directory,codexHome:directory,readSource:source,
      openThread:async id=>{state.opens.push(id);},
      desktopRequest:async data=>{state.legacy.push(data.operation);return {ok:false,code:'desktop_unavailable',sent:false};},
      readHistory:()=>({source:'rollout',runtime:'unavailable',canSend:false,messages:[]}),
      lifecycle:{locations:()=>[{id:'fixture',cwd:directory,label:'Fixture'}],tickMs:100000,
        create:async()=>{state.creates++;present=true;return {status:'created',threadId,verified:true,processStopped:true};}},
      officialQueue:{enabled:flag,run:async data=>{
        assert.equal(data.threadId,threadId);state.calls.push(data);
        if(data.operation==='probe')return {state:'available'};
        if(data.operation==='baseline')return state.baselineUnavailable?{state:'unavailable'}:{state:'available',baseline};
        if(data.operation==='add'&&state.loseAdd)throw Error('lost ACK after native enqueue');
        if(data.operation==='add')return {state:'native_queued',queueId:state.queueId};
        assert.equal(data.operation,'check');assert.deepEqual(data.baseline,baseline);
        return state.checked==='accepted'?{state:'accepted',turnId:state.turnId}:{state:state.checked,queueId:state.queueId};
      }}
    });
    await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
    base='http://127.0.0.1:'+app.server.address().port;
    const auth={Authorization:'Bearer '+app.auth.localToken};
    const {csrfToken}=await fetch(base+'/api/catalog',{headers:auth}).then(r=>r.json());
    headers={...auth,Origin:base,'Content-Type':'application/json','X-Navigator-Token':csrfToken};
  }
  async function close() {app.server.closeAllConnections();await new Promise(done=>app.server.close(done));}
  await start(enabled);t.after(async()=>{await close();rmSync(directory,{recursive:true,force:true});});
  return {state,get app(){return app;},async restart(flag){await close();await start(flag);},
    async post(input,suffix=''){const r=await fetch(base+'/api/tasks'+suffix,{method:'POST',headers,body:JSON.stringify(input)});return {status:r.status,data:await r.json()};},
    async get(path){const r=await fetch(base+'/api/'+path,{headers});assert.equal(r.status,200);return r.json();},
    async settle(id){await app.lifecycle.running.get(id);return app.lifecycle.receipt(app.lifecycle.row(id));},
  };
}

test('normal create sends its first text through the original Codex queue and reports native acceptance separately',async t=>{
  const f=await fixture(t),input={...newInput(),autoDirect:false};
  const initial=await f.post(input);assert.equal(initial.status,202);assert.equal(initial.data.initialMessage.route,'codex-queue');
  const created=await f.settle(input.requestId), mid=created.initialMessage.requestId;
  assert.equal(created.status,'succeeded');assert.equal(created.creationStatus,'created');assert.notEqual(mid,input.requestId);
  assert.deepEqual(created.initialMessage,{requestId:mid,route:'codex-queue',status:'queued',openStatus:'requested'});
  assert.equal(f.state.creates,1);assert.deepEqual(f.state.opens,[threadId]);assert.deepEqual(f.state.legacy,[]);
  assert.deepEqual(f.state.calls.map(c=>c.operation),['probe','baseline','add']);
  assert.equal(f.state.calls.at(-1).requestId,mid);assert.equal(f.state.calls.at(-1).text,input.initialQuery);
  assert.equal(f.app.store.db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0);
  assert.equal(Object.hasOwn(JSON.parse(f.app.lifecycle.row(input.requestId).payload),'initialQuery'),false);
  assert.equal(f.app.store.db.prepare('SELECT text FROM official_queue_items WHERE id=?').get(mid).text,input.initialQuery);
  assert.equal((await f.get('tasks/'+threadId+'/codex-queue')).items[0].requestId,mid);
  f.state.checked='accepted';
  const accepted=await f.get('task-operations/'+input.requestId);
  assert.equal(accepted.initialMessage.status,'accepted');assert.equal(accepted.initialMessage.turnId,f.state.turnId);
  assert.equal(f.app.store.db.prepare('SELECT text FROM official_queue_items WHERE id=?').get(mid).text,'');
  assert.ok(!JSON.stringify(accepted).includes(input.initialQuery));
  assert.equal((await f.post({...input,initialQuery:'different'})).status,409);
  await f.restart(true);
  assert.equal((await f.post(input)).data.initialMessage.status,'accepted');
  assert.deepEqual((await f.get('task-operations/'+input.requestId)).initialMessage,accepted.initialMessage);
  assert.equal(f.state.creates,1);assert.equal(f.state.calls.filter(c=>c.operation==='add').length,1);assert.equal(f.state.opens.length,1);
});

test('a lost native first-message ACK stays on its original UUID across server restart and disabled admission',async t=>{
  const f=await fixture(t),input=newInput();f.state.loseAdd=true;
  await f.post(input);const created=await f.settle(input.requestId);
  assert.equal(created.creationStatus,'created');assert.equal(created.initialMessage.status,'unknown');
  await f.restart(false);
  const retained=await f.get('task-operations/'+input.requestId);
  assert.deepEqual(retained.initialMessage,created.initialMessage);
  await f.restart(true);f.state.checked='accepted';
  const result=await f.get('task-operations/'+input.requestId);
  assert.equal(result.initialMessage.status,'accepted');assert.equal(result.initialMessage.requestId,created.initialMessage.requestId);
  assert.equal(result.initialMessage.turnId,f.state.turnId);assert.equal(f.state.creates,1);
  assert.deepEqual(f.state.calls.map(c=>c.operation),['probe','baseline','add','check']);assert.deepEqual(f.state.opens,[]);assert.deepEqual(f.state.legacy,[]);
});

test('a definite preflight refusal preserves first text and the same verified thread for retry',async t=>{
  const f=await fixture(t),input=newInput();f.state.baselineUnavailable=true;
  await f.post(input);const waiting=await f.settle(input.requestId);
  assert.equal(waiting.creationStatus,'created');assert.equal(waiting.initialMessage.status,'not_queued');
  assert.deepEqual(f.state.calls.map(c=>c.operation),['probe','baseline']);
  assert.equal(JSON.parse(f.app.lifecycle.row(input.requestId).payload).initialQuery,input.initialQuery);
  const legacy=await f.post({requestId:waiting.initialMessage.requestId,text:input.initialQuery,enqueue:true},'/'+threadId+'/messages');
  assert.equal(legacy.status,409);assert.equal(f.app.store.db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0);
  f.state.baselineUnavailable=false;
  const wrongText=await f.post({intent:'queue-and-open',requestId:waiting.initialMessage.requestId,text:'different'},'/'+threadId+'/send');
  const wrongIntent=await f.post({requestId:waiting.initialMessage.requestId,text:input.initialQuery},'/'+threadId+'/codex-queue');
  assert.equal(wrongText.status,409);assert.equal(wrongIntent.status,409);
  assert.equal(f.state.calls.filter(c=>c.operation==='add').length,0);assert.deepEqual(f.state.opens,[]);
  await f.restart(true);f.state.baselineUnavailable=false;
  const ready=await f.get('task-operations/'+input.requestId);
  assert.equal(ready.initialMessage.status,'queued');assert.equal(ready.initialMessage.requestId,waiting.initialMessage.requestId);
  assert.equal(f.state.creates,1);assert.deepEqual(f.state.opens,[threadId]);
  assert.equal(f.state.calls.filter(c=>c.operation==='add').length,1);
});

test('new attachment manifests retain their existing upload handoff on a machine with the official queue enabled',async t=>{
  const f=await fixture(t),input={...newInput(),initialAttachmentUploads:[{id:randomUUID(),name:'note.txt',size:5,mime:'text/plain'}]};
  assert.equal((await f.post(input)).status,202);const created=await f.settle(input.requestId);
  assert.equal(created.creationStatus,'created');assert.equal(created.initialMessage.route,undefined);
  assert.ok(created.initialMessage.uploadProgress);
  assert.deepEqual(f.state.calls,[]);assert.equal(f.state.creates,1);
});

test('a started native handoff with a missing ledger and an older unknown legacy submission are never reissued or rerouted',async t=>{
  const f=await fixture(t,false),input=newInput();await f.post(input);const legacy=await f.settle(input.requestId);
  assert.equal(legacy.initialMessage.route,undefined);const mid=legacy.initialMessage.requestId;
  f.app.store.db.prepare('DELETE FROM outgoing_messages WHERE id=?').run(mid);
  f.app.store.db.prepare("UPDATE dispatches SET status='unknown' WHERE id=?").run(mid);
  await f.restart(true);
  assert.equal((await f.post(input)).data.initialMessage.status,'unknown');
  assert.equal((await f.get('task-operations/'+input.requestId)).initialMessage.route,undefined);
  assert.deepEqual(f.state.calls,[]);assert.equal(f.state.creates,1);
  // Represent an interrupted NEW route after it entered send, with no recoverable native claim.
  f.app.store.db.prepare('DELETE FROM dispatches WHERE id=?').run(mid);
  f.app.store.db.prepare("UPDATE lifecycle_operations SET status='unknown',plan=? WHERE id=?")
    .run(JSON.stringify({creationStatus:'created',codexQueueFirstId:mid,initialMessageStarted:true}),input.requestId);
  const stopped=await f.get('task-operations/'+input.requestId);
  assert.equal(stopped.initialMessage.code,'initial_message_receipt_missing');assert.equal(stopped.initialMessage.status,'unknown');
  await f.app.lifecycle.tick();assert.deepEqual(f.state.calls,[]);assert.equal(f.state.creates,1);
});
