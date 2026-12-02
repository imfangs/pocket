import test from 'node:test';
import assert from 'node:assert/strict';
import { createSubmissionReadPolicy, readOriginalSubmissionReceipt, unknownReceiptReadIntervalMs } from '../src/submissionReadPolicy.ts';
import { createSubmittedQueryStore, withSubmittedQueryPost } from '../src/submittedQueries.ts';
import { ReceiptMismatchError, withManualNativeCheck } from '../src/receiptCheck.ts';
import { verifyNativeUploadReceipt } from '../src/submissionReceipt.ts';

const threadId = 'thread', requestId = 'original-request';
function fixture(status = 'unknown') {
  const store = createSubmittedQueryStore();
  store.seed({ threadId, requestId, text: 'Immutable submitted query', status });
  return store;
}
const current = store => store.getThread(threadId)[0];
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function reader(status, calls, id = requestId) {
  return async (path, method, body, { signal }) => {
    calls.push({ path, method, body }); signal.throwIfAborted();
    return { requestId: id, status };
  };
}
const options = () => ({ automatic: true, signal: new AbortController().signal });

test('an unknown submission is accepted by a GET of its existing original receipt only', async () => {
  const store = fixture(), calls = [];
  const receipt = await readOriginalSubmissionReceipt(threadId, requestId, store, reader('accepted', calls), options());
  assert.deepEqual(calls, [{ path: `/api/tasks/${threadId}/messages/${requestId}`, method: 'GET', body: undefined }]);
  assert.equal(receipt.status, 'accepted'); assert.equal(current(store).status, 'accepted');
  assert.equal(current(store).text, 'Immutable submitted query'); assert.equal(current(store).requestId, requestId);
});

test('a native upload reservation requires its ordered original files and a confirmed native turn before an automatic receipt read can accept it', async () => {
  const store = createSubmittedQueryStore(), nativeDelivery = 'queue-and-open';
  const files = ['notes.txt', 'notes-2.txt'].map((name, i) => ({id: '11000000-0000-4000-8000-00000000000' + i, name, mime:'text/plain', size:12}));
  store.seed({threadId, requestId, text:'', status:'queued', nativeDelivery, attachmentUploads:files,
    uploadProgress:{total:2, uploaded:2, status:'ready'}});
  const receipt = {requestId, status:'accepted', nativeDelivery, nativeStatus:'accepted', uploadProgress:{status:'ready', total:2, uploaded:2},
    attachmentUploads:files.map(f=>({...f,status:'uploaded',attachment:{...f,kind:'file',sha256:'a'.repeat(64),url:`/api/tasks/${threadId}/attachments/${f.id}`}})),
    turnId:'11000000-0000-4000-8000-000000000019'};
  for (const patch of [{nativeStatus:undefined}, {turnId:null}, {attachmentUploads:[...files].reverse()}]) {
    await assert.rejects(readOriginalSubmissionReceipt(threadId, requestId, store, async () => ({...receipt, ...patch}), options()), /不匹配/);
    assert.equal(current(store).status, 'queued');
  }
  const shallowPath = `/api/tasks/${threadId}/messages/${requestId}`;
  const pending = {...receipt, status:'unknown', nativeStatus:'unknown', turnId:undefined};
  await readOriginalSubmissionReceipt(threadId, requestId, store, async path => {
    assert.equal(path, shallowPath); return pending;
  }, options());
  await readOriginalSubmissionReceipt(threadId, requestId, store, async path => {
    assert.equal(path, shallowPath + '?depth=deep'); return receipt;
  }, {...options(), automatic:false});
  assert.equal(current(store).status, 'accepted');
});

test('a visible native reservation gets two automatic original-ID checks per opened scope', () => {
  let now = 0;
  const policy = createSubmissionReadPolicy(() => now);
  assert.ok(policy.claimNative(threadId, requestId, 'native_queued')); assert.equal(policy.claimNative(threadId, requestId, 'unknown'), false);
  now += unknownReceiptReadIntervalMs; assert.ok(policy.claimNative(threadId, requestId, 'unknown'));
  now += unknownReceiptReadIntervalMs * 100; assert.equal(policy.claimNative(threadId, requestId, 'unknown'), false);
  policy.reset();
  for (const status of ['accepted','rejected']) assert.equal(policy.claimNative(threadId, requestId, status), false);
  assert.ok(policy.claimNative(threadId, requestId, 'native_queued'));
});

test('a missing native dispatch is reported only to a manual check and preserves the original reservation', async () => {
  const store = createSubmittedQueryStore();
  store.seed({ threadId, requestId, text: 'Keep the original caption', status: 'unknown',
    nativeDelivery: 'queue-and-open', nativeStatus: 'unknown' });
  const original = current(store), absence = { requestId, status:'not_found' };
  for (const automatic of [true, false]) {
    const result = await readOriginalSubmissionReceipt(threadId, requestId, store, async () => absence, { ...options(), automatic });
    assert.equal(result, automatic ? null : absence);
    assert.equal(current(store), original);
  }
  for (const response of [{...absence, requestId:'another'}, {...absence, turnId:'some-turn'}, {requestId, status:'unknown'}]) {
    await assert.rejects(readOriginalSubmissionReceipt(threadId, requestId, store, async () => response, options()), ReceiptMismatchError);
    assert.equal(current(store), original);
  }
});

test('manual original-ID checks distinguish absence, unconfirmed delivery, mismatches and service failure', async () => {
  const statuses = ['unknown','pending','native_queued','accepted','rejected'];
  const cases = statuses.map(status => [
    {requestId, status:status === 'native_queued' ? 'queued' : status, nativeStatus:status},
    status === 'accepted' || status === 'rejected' ? undefined : status,
  ]);
  cases.push([{requestId, status:'not_found'},'missing'], [{requestId:'another',status:'not_found'},'mismatch'],
    [Object.assign(new Error(), {status:404}),'missing'], [Object.assign(new Error(), {status:503}),'failed'],
    [new ReceiptMismatchError('Wrong manifest'),'mismatch']);
  for (const [response, outcome] of cases) {
    const reported = [];
    const result = await withManualNativeCheck(requestId, async () => {
      if (response instanceof Error) throw response;
      return response;
    }, (id, state) => reported.push([id,state]));
    assert.deepEqual(reported, [[requestId,'checking'], [requestId,outcome]]);
    assert.equal(result, response instanceof Error || outcome === 'mismatch' ? undefined : response);
  }
});

test('verified native file identity rejects a changed stored digest, original digest or attachment URL', () => {
  const thread = '11000000-0000-4000-8000-000000000010', id = '11000000-0000-4000-8000-000000000011';
  const file = {id,name:'image.png',mime:'image/png',size:12};
  const stored = {...file,kind:'image',url:`/api/tasks/${thread}/attachments/${id}`,sha256:'a'.repeat(64),sourceSha256:'b'.repeat(64)};
  const receipt = patch => ({status:'unknown',nativeStatus:'unknown',nativeDelivery:'queue-and-open',
    uploadProgress:{status:'ready',uploaded:1,total:1},attachmentUploads:[{...file,status:'uploaded',attachment:{...stored,...patch}}]});
  for (const patch of [{sha256:'c'.repeat(64)}, {sourceSha256:'c'.repeat(64)}, {url:'/unrelated'}]) {
    assert.throws(() => verifyNativeUploadReceipt(thread,'queue-and-open',[file],receipt(patch),[stored]), ReceiptMismatchError);
  }
  assert.deepEqual(verifyNativeUploadReceipt(thread,'queue-and-open',[file],receipt({}),[stored]), [stored]);
});

test('repeated missing automatic receipts preserve unknown and have a ten-second per-request cooldown', async () => {
  const store = fixture(), calls = []; let now = 0;
  store.receipt(threadId, { requestId, status: 'unknown', code: 'submission_interrupted' });
  const policy = createSubmissionReadPolicy(() => now);
  const check = async () => {
    policy.observe(threadId, store.getThread(threadId));
    if (policy.claimUnknown(threadId, requestId))
      await readOriginalSubmissionReceipt(threadId, requestId, store, reader('not_found', calls), options());
  };
  await check(); assert.equal(calls.length, 1, 'The first read has no initial delay');
  for (now of [0, 1, 1500, 5000, unknownReceiptReadIntervalMs - 1]) await check();
  assert.equal(calls.length, 1); assert.equal(current(store).status, 'unknown');
  assert.equal(current(store).code, 'submission_interrupted');
  now = unknownReceiptReadIntervalMs; await check();
  assert.equal(calls.length, 2); assert.equal(current(store).status, 'unknown');
  assert.equal(current(store).code, 'submission_interrupted', 'An automatic missing result preserves the original unknown reason');
  assert.ok(calls.every(call => call.method === 'GET' && call.body === undefined));
  assert.ok(store.reloadBlocker(), 'Missing evidence does not authorize restore or a replay');
});

test('unknown reads keep pacing while queued or pending, and prune terminal, dismissed and echoed entries', () => {
  let now = 0; const policy = createSubmissionReadPolicy(() => now);
  const entry = { requestId, status: 'unknown' };
  policy.observe(threadId, [entry]); assert.equal(policy.claimUnknown(threadId, requestId), true);
  now = 1;
  for (const status of ['queued', 'pending', 'editing']) {
    policy.observe(threadId, [{ ...entry, status }]); assert.equal(policy.claimUnknown(threadId, requestId), false);
  }
  for (const patch of [{ status: 'accepted' }, { status: 'rejected' }, { status: 'cancelled' }, { dismissed: true }, { echoed: true }]) {
    policy.observe(threadId, [{ ...entry, ...patch }]);
    policy.observe(threadId, [entry]); assert.equal(policy.claimUnknown(threadId, requestId), true);
  }
  assert.equal(policy.claimUnknown('other-thread', requestId), true, 'A thread change resets page-local pacing');
  policy.reset(); assert.equal(policy.claimUnknown('other-thread', requestId), true);
});

test('a manual check retains its existing missing-result behavior and bypasses automatic cooldown', async () => {
  const store = fixture(), calls = [], policy = createSubmissionReadPolicy(() => 0);
  assert.equal(policy.claimUnknown(threadId, requestId), true);
  assert.equal(policy.claimUnknown(threadId, requestId, true), true);
  await readOriginalSubmissionReceipt(threadId, requestId, store, reader('not_found', calls),
    { automatic: false, signal: new AbortController().signal });
  assert.equal(current(store).status, 'not_found'); assert.equal(calls.length, 1);
});

test('a receipt with a different request identity cannot accept the unknown query', async () => {
  const store = fixture(), calls = [];
  await assert.rejects(readOriginalSubmissionReceipt(threadId, requestId, store, reader('accepted', calls, 'another-request'), options()), /不匹配/);
  assert.equal(current(store).status, 'unknown'); assert.equal(current(store).requestId, requestId);
});

test('a cancelled or cleared submission cannot be revived by a late automatic GET', async () => {
  for (const cancel of [store => store.receipt(threadId, { requestId, status: 'cancelled' }), store => store.clear()]) {
    const store = fixture(), gate = deferred();
    const reading = readOriginalSubmissionReceipt(threadId, requestId, store, () => gate.promise, options());
    cancel(store); gate.resolve({ requestId, status: 'accepted' });
    assert.equal(await reading, null); assert.notEqual(current(store)?.status, 'accepted');
  }
});

test('view cancellation and scope reset reject an ignored-abort response before it changes retained state', async () => {
  const store = fixture(), view = new AbortController(), gate = deferred(), policy = createSubmissionReadPolicy(() => 0);
  policy.claimUnknown(threadId, requestId);
  const reading = readOriginalSubmissionReceipt(threadId, requestId, store, () => gate.promise,
    { automatic: true, signal: view.signal });
  view.abort(); policy.reset();
  gate.resolve({ requestId, status: 'accepted' });
  await assert.rejects(reading, { name: 'AbortError' }); assert.equal(current(store).status, 'unknown');
  assert.equal(policy.claimUnknown('new-thread', requestId), true);
});

test('the original POST stays owned through missing GETs, and its late accepted acknowledgement wins', async () => {
  const store = fixture('submitting'), acknowledgement = deferred(); let originalPosts = 0;
  const post = withSubmittedQueryPost(store, threadId, requestId, async () => { originalPosts++; return acknowledgement.promise; });
  const calls = [];
  await readOriginalSubmissionReceipt(threadId, requestId, store, reader('not_found', calls), options());
  assert.equal(current(store).status, 'unknown', 'The active original POST keeps absence inconclusive');
  const stale = deferred();
  const reading = readOriginalSubmissionReceipt(threadId, requestId, store, () => stale.promise, options());
  acknowledgement.resolve({ requestId, status: 'accepted' }); store.receipt(threadId, await post);
  stale.resolve({ requestId, status: 'rejected', code: 'old_result' }); await reading;
  assert.equal(current(store).status, 'accepted'); assert.equal(originalPosts, 1);
  assert.deepEqual(calls.map(call => call.method), ['GET'], 'No receipt check replays a POST');
});

test('positive queued and rejected original receipts continue through the shared store', async () => {
  for (const status of ['queued', 'rejected']) {
    const store = fixture();
    await readOriginalSubmissionReceipt(threadId, requestId, store, reader(status, []), options());
    assert.equal(current(store).status, status);
  }
});
