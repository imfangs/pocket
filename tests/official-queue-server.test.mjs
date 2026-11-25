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

async function fixture(t, run, enabled = true) {
  const directory = mkdtempSync(join(tmpdir(), 'pocket-official-queue-'));
  const source = { threads: [threadId,otherId].map(id => ({ id, title:'Synthetic task', archived:false })), projects:[], sourceInfo:{} };
  let app, base, auth, writes;
  async function start(enabled) {
    app = makeApp({ dataDir:directory, codexHome:directory, officialQueue:{ enabled, run }, readSource:() => source,
      openThread:async () => { throw Error('unexpected open'); },
      desktopRequest:async () => ({ ok:false, code:'desktop_unavailable', sent:false }),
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
    codexHome:directory,
    async restart(enabled) { await close(); await start(enabled); },
    get(path='codex-queue', id=threadId, authenticated=true) {
      return fetch(base + '/api/tasks/' + id + '/' + path, { headers:authenticated ? auth : {} });
    },
    post(data, path='codex-queue', csrf=true) {
      const headers = { ...writes };
      if (!csrf) delete headers['X-Navigator-Token'];
      return fetch(base + '/api/tasks/' + threadId + '/' + path, { method:'POST', headers, body:JSON.stringify(data) });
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
  assert.deepEqual(await (await f.get()).json(), { available:true, items:[] });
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
