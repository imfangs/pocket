import './helpers/block-native-open.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { makeApp } from '../server/index.mjs';

const threadId = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const otherId = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
const before = { anchors:[{ turnId:otherId, itemId:'last-item' }], atStart:true };
const baseline = { state:'available', baseline:before };
const input = () => ({ requestId: randomUUID(), text: '  keep my text\nexactly  ' });

async function fixture(t, run, enabled = true, openThread = async () => { throw Error('unexpected open'); }) {
  const directory = mkdtempSync(join(tmpdir(), 'pocket-official-queue-'));
  const source = { threads: [threadId,otherId].map(id => ({ id, title:'Synthetic task', archived:false })), projects:[], sourceInfo:{} };
  let app, base, auth, writes;
  const desktopCalls = [];
  async function start(enabled) {
    app = makeApp({ dataDir:directory, codexHome:directory, officialQueue:{ enabled, run }, readSource:() => source,
      openThread,
      desktopRequest:async payload => {
        desktopCalls.push(payload.operation);
        return { ok:false, code:'desktop_unavailable', sent:false };
      },
      readHistory:() => ({ source:'rollout', runtime:'unavailable', canSend:false, messages:[] }) });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + app.server.address().port;
    auth = { Authorization:'Bearer ' + app.auth.localToken };
    const catalog = await fetch(base + '/api/catalog', { headers:auth }).then(r => r.json());
    writes = { ...auth, Origin:base, 'Content-Type':'application/json', 'X-Navigator-Token':catalog.csrfToken };
  }
  async function close() {
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
  }
  await start(enabled);
  t.after(async () => { await close(); rmSync(directory,{ recursive:true,force:true }); });
  return {
    get db() { return app.store.db; },
    get app() { return app; },
    source,
    desktopCalls,
    codexHome:directory,
    async restart(enabled) { await close(); await start(enabled); },
    get(path='codex-queue', id=threadId, authenticated=true) {
      return fetch(base + '/api/tasks/' + id + '/' + path, { headers:authenticated ? auth : {} });
    },
    post(data, path='codex-queue', csrf=true, { id=threadId, authenticated=true, signal } = {}) {
      const headers = { ...writes };
      if (!csrf) delete headers['X-Navigator-Token'];
      if (!authenticated) delete headers.Authorization;
      const url = path === 'open' ? '/api/open/' + id : '/api/tasks/' + id + '/' + path;
      return fetch(base + url, { method:'POST', headers, body:JSON.stringify(data), signal });
    },
  };
}

test('Codex queue uses exact input, shares one probe, and checks the receipt without resubmitting', async t => {
  const req = input(), queueId = randomUUID(), turnId = randomUUID(), calls = [];
  let checkResult = { state:'native_queued', queueId:randomUUID() };
  const f = await fixture(t, async payload => {
    calls.push(payload);
    if (payload.operation === 'probe') return { state:'available' };
    if (payload.operation === 'baseline') return baseline;
    if (payload.operation === 'check') assert.deepEqual(payload.baseline, before);
    if (payload.operation === 'add') {
      const claim = f.db.prepare('SELECT baseline,text_hash,status FROM official_queue_items WHERE id=?').get(req.requestId);
      assert.equal(claim.status, 'pending');
      assert.deepEqual(JSON.parse(claim.baseline), before);
      assert.equal(claim.text_hash, createHash('sha256').update(req.text).digest('hex'));
    }
    assert.equal(payload.text, req.text);
    assert.equal(payload.requestId, req.requestId);
    assert.equal(payload.threadId, threadId);
    return payload.operation === 'add' ? { state:'native_queued', queueId } : checkResult;
  });
  assert.equal((await f.get('codex-queue', threadId, false)).status, 401);
  assert.equal((await f.post(req, 'codex-queue', false)).status, 403);
  assert.equal((await (await f.get('history')).json()).codexQueueSupported, true);
  assert.deepEqual(calls, []);
  assert.deepEqual(await (await f.get()).json(), { available:true, canSendAndOpen:true, items:[] });
  assert.deepEqual(await (await f.post(req)).json(), { ...req, status:'native_queued' });
  assert.equal((await f.post({ ...req, text:req.text + 'changed' })).status, 409);
  assert.equal((await f.post(req, 'messages')).status, 409);
  assert.equal((await f.get('codex-queue/' + req.requestId, otherId)).status, 404);
  // A different native queue item cannot take over our observed queue receipt.
  assert.equal((await (await f.get('codex-queue/' + req.requestId)).json()).status, 'unknown');
  checkResult = { state:'unknown' };
  assert.equal((await (await f.get('codex-queue/' + req.requestId)).json()).status, 'unknown');
  await f.restart(true);
  assert.equal((await (await f.post(req)).json()).status, 'unknown');
  checkResult = { state:'accepted', turnId };
  assert.deepEqual(await (await f.get('codex-queue/' + req.requestId)).json(), { ...req, status:'accepted', turnId });
  const retired = { ...req, text:'', status:'accepted', turnId };
  assert.equal(f.db.prepare('SELECT text FROM official_queue_items WHERE id=?').get(req.requestId).text, '');
  assert.deepEqual(await (await f.post(req)).json(), retired);
  assert.equal((await f.post({ ...req, text:'other' })).status,409);
  assert.deepEqual(await (await f.get('codex-queue/' + req.requestId)).json(), retired);
  assert.deepEqual(calls.map(c => c.operation), ['probe','baseline','add','check','check','check']);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM dispatches').get().n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM outgoing_messages').get().n, 0);
  await f.restart(false);
  assert.deepEqual(await (await f.get()).json(), { available:false, items:[retired] });
  assert.equal((await (await f.get('history')).json()).codexQueueSupported, true);
  assert.equal((await f.post(req, 'messages')).status, 409);
});

test('write claims survive lost replies and overlapping requests and never absorb legacy IDs', async t => {
  let signalStart, releaseAdd, adds = 0;
  const started = new Promise(resolve => { signalStart = resolve; });
  const hold = new Promise(resolve => { releaseAdd = resolve; });
  const f = await fixture(t, async ({operation}) => {
    if (operation === 'probe') return { state:'available' };
    if (operation === 'baseline') return baseline;
    if (operation === 'add') { adds++; signalStart(); await hold; throw Error('lost ack'); }
    return { state:'accepted' }; // Missing the original turn ID cannot settle a receipt.
  });
  const req = input();
  for (const status of ['queued','unknown','pending','accepted']) {
    const legacy = input();
    f.db.prepare('INSERT INTO dispatches(id,thread_id,text_hash,status,created_at) VALUES(?,?,?,?,?)').run(legacy.requestId.toUpperCase(),threadId,'old',status,Date.now());
    assert.equal((await f.post(legacy)).status, 409);
  }
  const response = f.post(req);
  await started;
  try {
    assert.equal((await (await f.post(req)).json()).status, 'pending');
    assert.equal((await (await f.get('codex-queue/' + req.requestId)).json()).status, 'pending');
    assert.equal((await f.post(req, 'messages')).status, 409);
  } finally { releaseAdd(); }
  assert.equal((await (await response).json()).status, 'unknown');
  assert.equal((await (await f.get('codex-queue/' + req.requestId)).json()).status, 'unknown');
  assert.equal(adds, 1);
});

test('off, unsupported, paused, archived and attachment submissions cannot perform a native add', async t => {
  const calls = [];
  const f = await fixture(t, async ({operation}) => { calls.push(operation); return { state:'unavailable' }; }, false);
  assert.equal((await (await f.get('history')).json()).codexQueueSupported, undefined);
  assert.deepEqual(await (await f.get()).json(), { available:false, items:[] });
  assert.equal((await f.post(input())).status, 409);
  assert.deepEqual(calls, []);
  await f.restart(true);
  assert.equal((await f.post({ ...input(), attachments:[] })).status, 400);
  assert.equal((await f.post(input())).status, 409);
  assert.equal((await (await f.get()).json()).available, false);
  f.db.prepare('INSERT INTO queue_pauses VALUES(?,?,?)').run(threadId, randomUUID(), Date.now());
  assert.equal((await f.post(input())).status, 409);
  f.db.prepare('DELETE FROM queue_pauses WHERE thread_id=?').run(threadId);
  f.source.threads[0].archived = true;
  f.app.sync();
  assert.equal((await f.post(input())).status, 409);
  assert.deepEqual(calls, ['probe']);
});

test('a claim persisted before a crash never resubmits, and a pause while probing precedes a new claim', async t => {
  let probing, finishProbe;
  const starts = new Promise(resolve => { probing = resolve; });
  const allowed = new Promise(resolve => { finishProbe = resolve; });
  const calls = [];
  const f = await fixture(t, async ({operation}) => {
    calls.push(operation);
    if (operation === 'probe') { probing(); return allowed; }
    return { state:'unknown' };
  });
  const interrupted = input();
  f.db.prepare("INSERT INTO official_queue_items(id,thread_id,text,status,created_at) VALUES(?,?,?,'pending',?)")
    .run(interrupted.requestId,threadId,interrupted.text,Date.now());
  await f.restart(true);
  assert.equal((await (await f.post(interrupted)).json()).status, 'unknown');
  assert.equal((await (await f.get('codex-queue/' + interrupted.requestId)).json()).status, 'unknown');
  const next = input();
  const submit = f.post(next);
  await starts;
  f.db.prepare('INSERT INTO queue_pauses VALUES(?,?,?)').run(threadId,randomUUID(),Date.now());
  finishProbe({ state:'available' });
  assert.equal((await submit).status, 409);
  assert.equal((await f.get('codex-queue/' + next.requestId)).status, 404);
  assert.deepEqual(calls, ['check','probe']);
});

test('missing or malformed pre-submission history leaves the request unclaimed', async t => {
  let snapshot = { state:'unavailable' };
  const calls = [];
  const f = await fixture(t, async ({ operation }) => {
    calls.push(operation);
    if (operation === 'probe') return { state:'available' };
    if (operation === 'baseline') return snapshot;
    return { state:'rejected' };
  });
  const req = input();
  assert.equal((await f.post(req)).status, 409);
  snapshot = { state:'available', baseline:{ anchors:[], atStart:false } };
  assert.equal((await f.post(req)).status, 409);
  assert.equal((await f.get('codex-queue/' + req.requestId)).status, 404);
  assert.deepEqual(calls, ['probe','baseline','baseline']);
  snapshot = { state:'available', baseline:{ anchors:[], atStart:true } };
  assert.equal((await (await f.post(req)).json()).status, 'rejected');
  assert.deepEqual(await (await f.post(req)).json(), { ...req, status:'rejected', text:'' });
  assert.equal((await f.post({ ...req, text:'different' })).status, 409);
  assert.equal(calls.filter(method => method === 'add').length, 1);
});

test('existing terminal rows retire their text while an interrupted old claim remains check-only', async t => {
  const req = input(), pending = input(), calls = [];
  const f = await fixture(t, async payload => { calls.push(payload); return { state:'unknown' }; });
  const db = f.db;
  db.exec(`DROP TABLE official_queue_items;
    CREATE TABLE official_queue_items(id TEXT PRIMARY KEY COLLATE NOCASE, thread_id TEXT NOT NULL,
      text TEXT NOT NULL,status TEXT NOT NULL,queue_id TEXT,turn_id TEXT,revision INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL)`);
  const put = db.prepare('INSERT INTO official_queue_items(id,thread_id,text,status,created_at) VALUES(?,?,?,?,?)');
  put.run(req.requestId,threadId,req.text,'rejected',1);
  put.run(pending.requestId,threadId,pending.text,'pending',2);
  await f.restart(true);
  assert.deepEqual(await (await f.post(req)).json(), { ...req, text:'', status:'rejected' });
  assert.equal((await f.post({ ...req, text:'altered' })).status, 409);
  assert.deepEqual(await (await f.post(pending)).json(), { ...pending, status:'unknown' });
  await f.get('codex-queue/' + pending.requestId);
  assert.deepEqual(calls, [{ operation:'check', codexHome:f.codexHome,
    threadId, requestId:pending.requestId, text:pending.text }]);
  assert.equal(f.db.prepare('SELECT text FROM official_queue_items WHERE id=?').get(req.requestId).text, '');
  assert.equal(f.db.prepare('SELECT text FROM official_queue_items WHERE id=?').get(pending.requestId).text, pending.text);
});

const sending = () => ({ ...input(), intent:'queue-and-open' });
const pause = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

test('send uses the explicit text intent, claims the UUID, and opens the exact cold thread only after native acknowledgement', async t => {
  const added = pause(), ack = pause(), opened = pause(), finishOpen = pause();
  const queueId = randomUUID(), calls = [], opens = [], req = sending();
  const f = await fixture(t, async p => {
    calls.push(p.operation);
    if (p.operation === 'probe') return { state:'available' };
    if (p.operation === 'baseline') return baseline;
    assert.equal(p.operation, 'add');
    assert.equal(p.threadId,threadId); assert.equal(p.requestId,req.requestId); assert.equal(p.text,req.text);
    added.release(); await ack.promise;
    return { state:'native_queued', queueId };
  }, true, async id => {
    assert.equal(id,threadId);
    const row = f.db.prepare('SELECT status,queue_id,open_status FROM official_queue_items WHERE id=?').get(req.requestId);
    assert.equal(row.status,'native_queued'); assert.equal(row.queue_id,queueId); assert.equal(row.open_status,'unknown');
    opens.push(id); opened.release(); await finishOpen.promise;
  });
  assert.equal((await (await f.get()).json()).canSendAndOpen,true);
  assert.equal((await f.post(req,'send',false)).status,403);
  assert.equal((await f.post(req,'send',true,{authenticated:false})).status,401);
  for (const bad of [{...req,intent:'immediate'},input(),{...req,attachments:[]},{...req,threadId:otherId}])
    assert.equal((await f.post(bad,'send')).status,400);
  assert.deepEqual(calls,['probe']); assert.equal(opens.length,0);

  const controller = new AbortController();
  const first = f.post(req,'send',true,{signal:controller.signal}).catch(e => e.name);
  await added.promise;
  try {
    assert.equal((await (await f.post(req,'send')).json()).status,'pending');
    assert.equal(opens.length,0);
    ack.release(); await opened.promise;
    assert.equal((await (await f.post(req,'send')).json()).openStatus,'unknown');
    // Simulate the browser losing its HTTP acknowledgement after the OS call.
    controller.abort(); assert.equal(await first,'AbortError');
  } finally { ack.release(); finishOpen.release(); }
  const expected = { requestId:req.requestId, text:req.text, status:'native_queued', openStatus:'requested' };
  let replay;
  for (let i=0; i<30; i++) {
    replay = await (await f.post(req,'send')).json();
    if (replay.openStatus === 'requested') break;
    await new Promise(resolve => setTimeout(resolve,5));
  }
  assert.deepEqual(replay,expected);
  await f.restart(true);
  assert.deepEqual(await (await f.post(req,'send')).json(),expected);
  assert.deepEqual(await (await f.post({requestId:req.requestId,text:req.text})).json(),expected);
  assert.equal((await f.post(req,'send',true,{id:otherId})).status,409);
  assert.equal((await f.post({...req,text:'changed'},'send')).status,409);
  assert.equal((await f.post({requestId:req.requestId,text:req.text},'messages')).status,409);
  assert.deepEqual(calls,['probe','baseline','add']); assert.deepEqual(opens,[threadId]);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0);
});

test('lost native acknowledgement, a prior queue-only claim, and legacy receipts never gain an auto-open on replay', async t => {
  let outcome = 'lost';
  const ops = [], opens = [], qid = randomUUID();
  const f = await fixture(t, async ({operation}) => {
    ops.push(operation);
    if (operation === 'probe') return {state:'available'};
    if (operation === 'baseline') return baseline;
    if (operation === 'add' && outcome === 'lost') throw Error('no reply');
    return {state:'native_queued',queueId:qid};
  }, true, async id => { opens.push(id); });
  const req=sending();
  assert.deepEqual(await (await f.post(req,'send')).json(), { requestId:req.requestId,text:req.text,status:'unknown',openStatus:'not_attempted' });
  await f.restart(true);
  assert.equal((await (await f.post(req,'send')).json()).status,'unknown');
  assert.equal((await (await f.get('codex-queue/'+req.requestId)).json()).status,'native_queued');
  assert.equal((await (await f.post(req,'send')).json()).openStatus,'not_attempted');
  outcome = 'ack';
  const only = input();
  const original = await (await f.post(only)).json();
  assert.deepEqual(await (await f.post({...only,intent:'queue-and-open'},'send')).json(),original);
  for (const status of ['pending','unknown','accepted','queued']) {
    const old=sending();
    f.db.prepare('INSERT INTO dispatches(id,thread_id,text_hash,status,created_at) VALUES(?,?,?,?,?)').run(old.requestId,threadId,'legacy',status,1);
    assert.equal((await f.post(old,'send')).status,409);
  }
  assert.deepEqual(opens,[]);assert.equal(ops.filter(x=>x==='add').length,2);
});

test('unavailable, paused and archived targets cannot submit or open; a change while awaiting the ACK suppresses only opening', async t => {
  let mode='unavailable';
  const adding=pause(), ack=pause(), calls=[], opens=[];
  const f=await fixture(t,async ({operation})=>{
    calls.push(operation);
    if (operation==='probe') return {state:mode==='unavailable'?'unavailable':'available'};
    if (operation==='baseline') return baseline;
    adding.release(); await ack.promise; return {state:'native_queued',queueId:randomUUID()};
  },false,async id=>{opens.push(id);});
  assert.equal((await (await f.get()).json()).canSendAndOpen,undefined);
  assert.equal((await f.post(sending(),'send')).status,409);assert.deepEqual(calls,[]);
  await f.restart(true);
  assert.equal((await f.post(sending(),'send')).status,409);
  assert.equal((await (await f.get()).json()).canSendAndOpen,undefined);
  mode='supported';await f.restart(true);
  f.db.prepare('INSERT INTO queue_pauses VALUES(?,?,?)').run(threadId,randomUUID(),Date.now());
  assert.equal((await f.post(sending(),'send')).status,409);
  assert.equal((await (await f.get()).json()).canSendAndOpen,undefined);
  f.db.prepare('DELETE FROM queue_pauses WHERE thread_id=?').run(threadId);
  const req=sending(), response=f.post(req,'send');
  await adding.promise;
  f.source.threads[0].archived=true;f.app.sync();ack.release();
  const receipt=await (await response).json();
  assert.equal(receipt.status,'native_queued');assert.equal(receipt.openStatus,'skipped');
  assert.equal((await f.post(sending(),'send')).status,409);
  assert.deepEqual(await (await f.post(req,'send')).json(),receipt);
  assert.deepEqual(opens,[]);assert.equal(calls.filter(x=>x==='add').length,1);
});

test('an unconfirmed open preserves the independent queue receipt and is never retried automatically', async t => {
  const opens=[], calls=[];
  const f=await fixture(t,async ({operation})=>{
    calls.push(operation);
    if(operation==='probe')return {state:'available'};
    if(operation==='baseline')return baseline;
    return {state:'native_queued',queueId:randomUUID()};
  },true,async id=>{opens.push(id);throw Error('Launch Services timed out');});
  const req=sending(), receipt=await (await f.post(req,'send')).json();
  assert.equal(receipt.status,'native_queued');assert.equal(receipt.openStatus,'unknown');
  await f.restart(false);
  assert.deepEqual(await (await f.post(req,'send')).json(),receipt);
  assert.equal((await (await f.get()).json()).canSendAndOpen,undefined);
  assert.deepEqual(opens,[threadId]);assert.deepEqual(calls,['probe','baseline','add']);
});

test('restarting across the native-write and open-request boundaries only returns the original receipt',async t=>{
  const opens=[], calls=[];
  const queueId=randomUUID();
  const f=await fixture(t,async ({operation})=>{calls.push(operation);return {state:'native_queued',queueId};},true,async id=>{opens.push(id);});
  const windows=[['pending','not_attempted'],['native_queued','not_attempted'],['native_queued','unknown'],['native_queued','requested']];
  const receipts=windows.map(([status,openStatus])=>{
    const req=sending();
    f.db.prepare('INSERT INTO official_queue_items(id,thread_id,text,text_hash,baseline,status,queue_id,open_status,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(req.requestId,threadId,req.text,createHash('sha256').update(req.text).digest('hex'),JSON.stringify(before),
        status,status==='native_queued'?queueId:null,openStatus,Date.now());
    return {req,status:status==='pending'?'unknown':status,openStatus};
  });
  await f.restart(true);
  for(const {req,status,openStatus} of receipts){
    const replies=await Promise.all([f.post(req,'send'),f.post(req,'send')]);
    for(const response of replies) assert.deepEqual(await response.json(),{requestId:req.requestId,text:req.text,status,openStatus});
  }
  assert.deepEqual(calls,[]);assert.deepEqual(opens,[]);
  const first=receipts[0].req;
  assert.equal((await (await f.get('codex-queue/'+first.requestId)).json()).status,'native_queued');
  assert.equal((await (await f.post(first,'send')).json()).openStatus,'not_attempted');
  assert.deepEqual(calls,['check']);assert.deepEqual(opens,[]);
});

test('open-only opens the selected original thread without starting legacy recovery or replaying any send',async t=>{
  const opens=[],calls=[];
  const opening=pause(), release=pause();
  let mode='lost-open-response';
  const f=await fixture(t,async ({operation})=>{calls.push(operation);throw Error('no queue calls expected');},true,async id=>{
    opens.push(id);
    if(mode==='lost-open-response'){opening.release();await release.promise;}
    if(mode==='launcher-failed')throw Error('private launcher diagnostic');
  });
  const legacy=input();
  f.db.prepare('INSERT INTO dispatches(id,thread_id,text_hash,status,created_at) VALUES(?,?,?,?,?)').run(legacy.requestId,threadId,'old','queued',1);
  f.db.prepare('INSERT INTO outgoing_messages(id,thread_id,text) VALUES(?,?,?)').run(legacy.requestId,threadId,legacy.text);
  f.db.prepare('INSERT INTO queue_pauses VALUES(?,?,?)').run(threadId,randomUUID(),Date.now());
  assert.equal((await f.post({intent:'open-only'},'open',false)).status,403);
  assert.equal((await f.post({intent:'open-only'},'open',true,{authenticated:false})).status,401);
  assert.equal((await f.post({intent:'open-only',text:'never send'},'open')).status,400);
  f.app.lifecycle.blocked.add(threadId);
  assert.equal((await f.post({intent:'open-only'},'open')).status,409);
  f.app.lifecycle.blocked.delete(threadId);
  assert.deepEqual(opens,[]);
  const controller=new AbortController();
  const lost=f.post({intent:'open-only'},'open',true,{signal:controller.signal}).catch(e=>e.name);
  await opening.promise;controller.abort();assert.equal(await lost,'AbortError');release.release();
  mode='normal';
  const response=await f.post({intent:'open-only'},'open');
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.status,'open_requested');assert.equal(result.thread.id,threadId);assert.deepEqual(result.connection,{status:'idle'});
  assert.equal((await (await f.get('connection')).json()).status,'idle');
  f.source.threads[1].archived=true;f.app.sync();
  const archived=await (await f.post({intent:'open-only'},'open',true,{id:otherId})).json();
  assert.equal(archived.status,'open_requested');assert.equal(archived.readOnly,true);assert.equal(archived.thread.id,otherId);
  assert.equal((await f.post({intent:'open-only'},'open',true,{id:randomUUID()})).status,404);
  mode='launcher-failed';
  assert.equal((await f.post({intent:'open-only'},'open')).status,503);
  assert.deepEqual(opens,[threadId,threadId,otherId,threadId]);
  assert.deepEqual(calls,[]);assert.deepEqual(f.desktopCalls,[]);
  assert.equal(f.db.prepare('SELECT status FROM dispatches WHERE id=?').get(legacy.requestId).status,'queued');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM official_queue_items').get().n,0);
});

test('the receipt endpoint reconciles an archived thread with the original claim and never opens or resends',async t=>{
  const req=input(), queueId=randomUUID(), turnId=randomUUID(), calls=[], opens=[];
  let observed={state:'unknown'};
  const f=await fixture(t,async p=>{
    calls.push(p.operation);
    switch(p.operation) {
      case 'probe': return {state:'available'};
      case 'baseline': return baseline;
      case 'add': return {state:'native_queued',queueId};
      case 'check':
        assert.deepEqual(p,{operation:'check',codexHome:f.codexHome,threadId,requestId:req.requestId,text:req.text,baseline:before});
        return observed;
      default: assert.fail('Unexpected native operation');
    }
  },true,async id=>{opens.push(id);});
  assert.equal((await (await f.post(req)).json()).status,'native_queued');
  f.source.threads[0].archived=true;
  f.app.sync();
  assert.equal((await (await f.get()).json()).available,false);
  const route='codex-queue/'+req.requestId;
  assert.equal((await (await f.get(route)).json()).status,'unknown');
  observed={state:'accepted',turnId};
  const settled=await (await f.get(route)).json();
  assert.deepEqual(settled,{...req,status:'accepted',turnId});
  assert.deepEqual(await (await f.get(route)).json(),{...settled,text:''});
  assert.deepEqual(await (await f.post({...req,intent:'queue-and-open'},'send')).json(),{...settled,text:''});
  assert.deepEqual(calls,['probe','baseline','add','check','check']);
  assert.deepEqual(opens,[]);
});
