import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, createHash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {makeApp} from '../server/index.mjs';

const gate = () => { let resolve; const promise = new Promise(r=>{resolve=r;}); return {promise,resolve}; };
async function sharedFixture(t) {
  const thread=randomUUID(), queue=randomUUID(), request=randomUUID(), operation=randomUUID(), turn=randomUUID(), file=randomUUID();
  const startRead=gate(), finishRead=gate(), startDelete=gate(), finishDelete=gate();
  const dir=mkdtempSync(join(tmpdir(),'pocket-conflicting-withdraw-'));
  const calls=[], payload=Buffer.from('original attachment for conflicting native receipts');
  const state={checkResult:null,afterDelete:{state:'unknown'},watchRead:false};
  const source={threads:[{id:thread,title:'Synthetic conflict',archived:false}],projects:[],sourceInfo:{}};
  const apps=[];
  async function service() {
    const app=makeApp({dataDir:dir,codexHome:dir,readSource:()=>source,readHistory:()=>({source:'rollout',messages:[]}),
      desktopRequest:async()=>({ok:false,code:'desktop_unavailable',sent:false}),openThread:async()=>{},officialQueue:{enabled:true,run:async v=>{
        calls.push(v.operation);
        switch(v.operation) {
          case 'probe': return {state:'available',canWithdrawOwnQueued:true};
          case 'baseline': return {state:'available',baseline:{anchors:[],atStart:true}};
          case 'add': return {state:'native_queued',queueId:queue};
          case 'check': if(state.watchRead){startRead.resolve();await finishRead.promise;}return state.checkResult ?? {state:'native_queued',queueId:queue};
          case 'withdraw': startDelete.resolve(); await finishDelete.promise; return {state:'withdrawn',requestId:request,queueId:queue};
          case 'withdraw-check': return state.afterDelete;
          default: throw Error('Unexpected helper invocation');
        }
      }}});
    await new Promise(r=>app.server.listen(0,'127.0.0.1',r)); apps.push(app);
    const origin='http://127.0.0.1:'+app.server.address().port, base=origin+'/api/tasks/'+thread+'/',auth={Authorization:'Bearer '+app.auth.localToken};
    const token=await fetch(origin+'/api/catalog',{headers:auth}).then(r=>r.json()).then(r=>r.csrfToken);
    const headers={...auth,Origin:origin,'X-Navigator-Token':token,'Content-Type':'application/json'};
    return {app,db:app.store.db,get:path=>fetch(base+path,{headers:auth}).then(r=>r.json()),
      post:(path,body)=>fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)}),
      upload:()=>fetch(base+'attachments/'+file+'?name=proof.txt',{method:'PUT',headers:{...headers,'Content-Type':'text/plain'},body:payload})};
  }
  t.after(async()=>{startRead.resolve();finishRead.resolve();finishDelete.resolve();for(const a of apps){a.server.closeAllConnections();await new Promise(r=>a.server.close(r));}rmSync(dir,{recursive:true,force:true});});
  const a=await service(), b=await service();assert.equal((await a.upload()).status,200);
  assert.equal((await(await a.post('send',{intent:'queue-and-open',requestId:request,text:'original',attachments:[file]})).json()).status,'native_queued');
  const original='codex-queue/'+request,wd=original+'/withdraw',readOp=original+'/withdrawals/'+operation,body={operationId:operation,expectedRevision:0};
  return {a,b,state,calls,original,wd,readOp,body,request,operation,turn,thread,queue,file,payload,startRead,finishRead,startDelete,finishDelete};
}

for (const readFirst of [false,true]) test('independent SQLite readers preserve both native witnesses and keep the original file bound, '+(readFirst?'read':'delete')+' first', async t=>{
  const f=await sharedFixture(t);f.state.watchRead=true;f.state.checkResult={state:'accepted',turnId:f.turn,itemId:'confirmed-original-user-item'};
  const reading=f.b.get(f.original);await f.startRead.promise;const withdrawing=f.a.post(f.wd,f.body);await f.startDelete.promise;
  if(readFirst){f.finishRead.resolve();assert.equal((await reading).turnId,f.turn);f.finishDelete.resolve();await withdrawing;}
  else{f.finishDelete.resolve();const waiting=await(await withdrawing).json();assert.equal(waiting.status,'unknown');assert.equal(waiting.code,'native_receipt_in_flight');assert.equal(waiting.nativeDeleteConfirmed,true);assert.deepEqual((await f.a.get('attachments')).attachments,[]);f.finishRead.resolve();assert.equal((await reading).turnId,f.turn);}
  const op=await f.a.get(f.readOp), row=await f.a.get(f.original);
  assert.deepEqual(op,{operationId:f.operation,originalRequestId:f.request,status:'unknown',code:'conflicting_native_receipt',turnId:f.turn,nativeDeleteConfirmed:true});
  assert.equal(row.status,'accepted');assert.equal(row.turnId,f.turn);assert.deepEqual(row.withdrawal,op);assert.equal(row.withdrawRevision,undefined);
  assert.deepEqual(await(await f.a.post(f.wd,f.body)).json(),op);
  assert.deepEqual((await f.a.get('attachments')).attachments,[]);
  assert.equal(f.a.db.prepare('SELECT message_id FROM attachment_dispatches WHERE request_id=?').get(f.request).message_id,'confirmed-original-user-item');
  assert.equal(f.a.db.prepare('SELECT attachment_id FROM attachment_links WHERE request_id=?').get(f.request).attachment_id,f.file);
  assert.equal(f.a.db.prepare('SELECT native_delete_queue_id FROM official_queue_withdrawals WHERE id=?').get(f.operation).native_delete_queue_id,f.queue);
  assert.equal((await f.a.post('send',{intent:'queue-and-open',requestId:randomUUID(),text:'stale composer',attachments:[f.file]})).status,409);
  assert.equal((await f.a.post('messages',{requestId:randomUUID(),text:'stale reservation',nativeDelivery:'queue-and-open',autoDirect:true,enqueue:true,attachmentUploads:[{id:f.file,name:'proof.txt',mime:'text/plain',size:f.payload.length,sourceSha256:createHash('sha256').update(f.payload).digest('hex')}]})).status,409);
  assert.equal(f.calls.filter(op=>op==='withdraw').length,1);
});

test('a definitely dead metadata reader cannot release a file by age or disappearance; the same operation can settle after a complete original-ID native check',async t=>{
  const f=await sharedFixture(t), dead=spawnSync(process.execPath,['-e',''],{stdio:'ignore'});assert.equal(dead.status,0);
  f.a.db.prepare('INSERT INTO official_queue_readers VALUES(?,?,?,?,?)').run(randomUUID(),f.thread,f.request,dead.pid,'previous-process');
  f.finishDelete.resolve();const held=await(await f.a.post(f.wd,f.body)).json();assert.equal(held.status,'unknown');assert.equal(held.nativeDeleteConfirmed,true);
  assert.equal((await f.a.get(f.readOp)).code,'native_receipt_in_flight');
  assert.equal(f.a.db.prepare('SELECT count(*) n FROM official_queue_readers WHERE original_id=?').get(f.request).n,0);
  assert.deepEqual((await f.a.get('attachments')).attachments,[]);
  f.state.afterDelete={state:'absent',requestId:f.request,queueId:randomUUID()};assert.equal((await f.a.get(f.readOp)).status,'unknown');
  f.state.afterDelete={state:'absent',requestId:f.request,queueId:f.queue};assert.equal((await f.a.get(f.readOp)).status,'withdrawn');
  assert.deepEqual((await f.a.get('attachments')).attachments.map(a=>a.id),[f.file]);assert.equal(f.calls.filter(op=>op==='withdraw').length,1);
});
