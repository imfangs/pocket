import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createAttachmentDraftController, createLocalAttachmentDrafts, attachmentPath, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from '../src/attachments.ts';
import { createAttachmentSubmissionManager } from '../src/attachmentSubmissionManager.ts';
import { createAttachmentUploadScheduler } from '../src/attachmentUploadScheduler.ts';
import { createSubmittedQueryStore } from '../src/submittedQueries.ts';

const threadId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherThread = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const requestId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const hash = 'c'.repeat(64);
const file = (name = 'selection.txt', type = 'text/plain') => new File(['hello'], name, { type });
const stages = (count = 2) => createLocalAttachmentDrafts(Array.from({ length: count }, (_, index) => file(`selection-${index}.txt`)));
const publicFile = item => ({ id: item.id, name: item.name, size: item.size, mime: item.mime, kind: item.kind,
  url: attachmentPath(threadId, item.id), sha256: hash, sourceSha256: hash, sourceSize: item.size });
const receiptFor = (files, uploaded = [], status = 'queued') => ({ requestId, status, queueRevision: 0,
  uploadProgress: { total: files.length, uploaded: uploaded.length, status: uploaded.length === files.length ? 'ready' : 'uploading' },
  attachmentUploads: files.map(item => ({ id: item.id, name: item.name, size: item.size, mime: item.mime,
    status: uploaded.includes(item.id) ? 'uploaded' : 'missing', ...(uploaded.includes(item.id) ? { attachment: publicFile(item) } : {}) })),
});
async function until(check) { for (let index = 0; index < 80; index++) { if (check()) return; await setImmediate(); } assert.ok(check()); }
function fixture(t, files = stages(), overrides = {}) {
  const drafts = new Map(), store = createSubmittedQueryStore(), puts = [], deletes = [], reads = [], finish = new Map();
  let current = receiptFor(files), selectedMachine = 'ged', posts = 0;
  const uploads = createAttachmentDraftController(drafts, {
    upload: async (thread, item, owner) => { puts.push({ thread, item, owner }); await new Promise(resolve => finish.set(item.id, resolve)); return publicFile(item); },
    metadata: async (_thread, id) => { reads.push(id); return publicFile(files.find(item => item.id === id)); },
    remove: async (_thread, id) => { deletes.push(id); return {}; }, list: async () => ({ attachments: [] }), ...overrides,
  }, async () => hash, createAttachmentUploadScheduler(), createAttachmentUploadScheduler(2));
  const manager = createAttachmentSubmissionManager(drafts, store, uploads, {
    reserve: async () => { posts++; throw Error('The first-message reservation was already made by Lifecycle'); },
    receipt: async () => current,
    cancel: async () => { current = { ...current, status: 'cancelled' }; return {}; },
  }, { machine: () => selectedMachine, intervalMs: 100000 });
  const intent = { threadId, requestId, text: 'Synthetic first query', files, autoDirect: true, enqueue: true };
  const proof = next => ({ threadId, machine: 'ged', receipt: next ?? current });
  t.after(() => { manager.dispose(); for (const release of finish.values()) release(); });
  return { drafts, store, uploads, manager, files, puts, deletes, reads, finish, intent, proof,
    get posts() { return posts; }, setReceipt(value) { current = value; }, setMachine(value) { selectedMachine = value; } };
}

test('new-conversation selection keeps Files and random IDs locally without any request', () => {
  const files = [file('photo.png', 'image/png'), file('notes.md', '')];
  const items = createLocalAttachmentDrafts(files);
  assert.equal(items[0].file, files[0]); assert.equal(items[1].file, files[1]);
  assert.equal(items[0].kind, 'image'); assert.equal(items[1].mime, 'application/octet-stream');
  assert.equal(new Set(items.map(item => item.id)).size, 2);
  assert.ok(items.every(item => item.status === 'queued' && !item.attachment && !item.sourceSha256));
});

test('local creation file validation bounds count, bytes and manifest names before reserving a conversation', () => {
  assert.throws(() => createLocalAttachmentDrafts(Array.from({ length: MAX_ATTACHMENTS + 1 }, () => file())), /最多/);
  assert.throws(() => createLocalAttachmentDrafts([new File([], 'empty.txt')]), /清单/);
  assert.throws(() => createLocalAttachmentDrafts([file('../unsafe.txt')]), /清单/);
  const oversized = file(); Object.defineProperty(oversized, 'size', { value: MAX_ATTACHMENT_BYTES + 1 });
  assert.throws(() => createLocalAttachmentDrafts([oversized]), /20 MB/);
  assert.deepEqual(createLocalAttachmentDrafts([]), []);
});

test('a verified reserved first message uploads original IDs without another POST or touching a newer composer', async t => {
  const f = fixture(t); f.drafts.set(threadId, { text: 'A newer independent draft' });
  const result = f.manager.adoptReserved(f.intent, f.proof());
  assert.equal(result.status, 'queued'); assert.equal(f.posts, 0);
  await until(() => f.puts.length === f.files.length);
  assert.deepEqual(f.puts.map(value => value.item.id), f.files.map(item => item.id));
  assert.ok(f.puts.every(value => value.thread === threadId && value.owner === requestId));
  assert.ok(f.puts.every((value, index) => value.item.file === f.files[index].file));
  assert.equal(f.drafts.get(threadId).text, 'A newer independent draft');
  assert.equal(f.uploads.get(threadId).length, 0);
  assert.equal(f.store.getThread(threadId).length, 1);
  assert.equal(f.store.getThread(threadId)[0].requestId, requestId);
  assert.equal(f.store.getThread(threadId)[0].status, 'uploading');
});

test('repeat handoff joins the owner and accepted watermarks block stale queued handoff after cleanup', async t => {
  const f = fixture(t), initial = f.proof();
  f.manager.adoptReserved(f.intent, initial); f.manager.adoptReserved(f.intent, initial);
  await until(() => f.puts.length === 2); assert.equal(f.posts, 0);
  for (const release of f.finish.values()) release();
  await until(() => f.uploads.getSubmission(threadId, requestId).every(item => item.status === 'uploaded'));
  f.setReceipt(receiptFor(f.files, f.files.map(item => item.id), 'accepted'));
  await f.manager.actions(threadId).check(requestId);
  assert.equal(f.store.getThread(threadId)[0].status, 'accepted');
  assert.equal(f.manager.hasSubmission(threadId, requestId), false);
  assert.equal(f.manager.adoptReserved(f.intent, initial).status, 'accepted');
  await setImmediate(); assert.equal(f.puts.length, 2); assert.equal(f.posts, 0);
});

test('scope, request, descriptor order, totals and uncertain outcome mismatches leave Files unclaimed', async t => {
  const f = fixture(t), valid = f.proof();
  const variants = [
    { ...valid, threadId: otherThread }, { ...valid, machine: 'wandou' }, { ...valid, machine: null },
    { ...valid, receipt: { ...valid.receipt, requestId: crypto.randomUUID() } },
    ...['unknown', 'not_found', 'cancelled', 'rejected'].map(status => ({ ...valid, receipt: { ...valid.receipt, status } })),
    { ...valid, receipt: { ...valid.receipt, uploadProgress: undefined } },
    { ...valid, receipt: { ...valid.receipt, attachmentUploads: [...valid.receipt.attachmentUploads].reverse() } },
    { ...valid, receipt: { ...valid.receipt, uploadProgress: { total: 3, uploaded: 0, status: 'uploading' } } },
    { ...valid, receipt: { ...valid.receipt, attachmentUploads: valid.receipt.attachmentUploads.map(item => ({ ...item, name: 'another.txt' })) } },
    { ...valid, receipt: { ...valid.receipt, attachmentUploads: valid.receipt.attachmentUploads.map(item => ({ ...item, status: 'unknown' })) } },
    { ...valid, receipt: { ...valid.receipt, attachmentUploads: valid.receipt.attachmentUploads.map(item => ({ ...item, sourceSha256: hash })) } },
  ];
  for (const invalid of variants) {
    assert.throws(() => f.manager.adoptReserved(f.intent, invalid), /回执/);
    assert.equal(f.uploads.hasSubmission(threadId, requestId), false);
    assert.equal(f.manager.hasSubmission(threadId, requestId), false);
  }
  await setImmediate(); assert.equal(f.puts.length, 0); assert.equal(f.posts, 0); assert.equal(f.store.getThread(threadId).length, 0);
  assert.ok(f.files.every(item => item.file instanceof File && item.status === 'queued'));
});

test('a changed machine or disposed App owner cannot adopt the old creation Files', async t => {
  const f = fixture(t); f.setMachine('wandou');
  assert.throws(() => f.manager.adoptReserved(f.intent, f.proof()), /回执/);
  f.setMachine('ged'); f.manager.dispose();
  assert.throws(() => f.manager.adoptReserved(f.intent, f.proof()), /已关闭/);
  assert.equal(f.puts.length, 0); assert.equal(f.posts, 0);
});

test('a paused reserved message holds original Files until the same server request becomes queued', async t => {
  const f = fixture(t); f.setReceipt(receiptFor(f.files, [], 'editing'));
  f.manager.adoptReserved(f.intent, f.proof()); await setImmediate();
  assert.equal(f.puts.length, 0);
  assert.equal(f.uploads.getSubmission(threadId, requestId)[0].file, f.files[0].file);
  f.setReceipt(receiptFor(f.files)); await f.manager.actions(threadId).check(requestId);
  await until(() => f.puts.length === 2); assert.equal(f.posts, 0);
});

test('authenticated partial upload metadata does not PUT an already uploaded original again', async t => {
  const f = fixture(t); f.setReceipt(receiptFor(f.files, [f.files[0].id]));
  f.manager.adoptReserved(f.intent, f.proof()); await until(() => f.puts.length === 1);
  assert.equal(f.puts[0].item.id, f.files[1].id);
  assert.equal(f.uploads.getSubmission(threadId, requestId)[0].status, 'uploaded');
  assert.equal(f.uploads.getSubmission(threadId, requestId)[0].attachment.id, f.files[0].id);
  assert.equal(f.posts, 0);
});

test('a mismatched existing-upload capability is rejected before adopting or sending any bytes', async t => {
  const f = fixture(t), value = receiptFor(f.files, [f.files[0].id]);
  value.attachmentUploads[0].attachment.url = attachmentPath(otherThread, f.files[0].id);
  assert.throws(() => f.manager.adoptReserved(f.intent, f.proof(value)), /回执/);
  assert.equal(f.uploads.hasSubmission(threadId, requestId), false); assert.equal(f.posts, 0); assert.equal(f.puts.length, 0);
});

test('first-message import does not steal an ID already owned by an independent draft', async t => {
  const f = fixture(t); f.drafts.set(threadId, { text: 'New text', attachments: [f.files[0]] });
  const previous = f.drafts.get(threadId);
  assert.throws(() => f.manager.adoptReserved(f.intent, f.proof()), /身份/);
  assert.equal(f.drafts.get(threadId), previous);
  assert.equal(f.manager.hasSubmission(threadId, requestId), false); assert.equal(f.puts.length, 0);
});

test('a fully accepted reserved message settles local Files without uploading them or reserving again', async t => {
  const f = fixture(t); f.setReceipt(receiptFor(f.files, f.files.map(item => item.id), 'accepted'));
  f.manager.adoptReserved(f.intent, f.proof()); await setImmediate();
  assert.equal(f.store.getThread(threadId)[0].status, 'accepted'); assert.equal(f.puts.length, 0); assert.equal(f.posts, 0);
  assert.equal(f.uploads.hasSubmission(threadId, requestId), false);
});

test('a duplicate handoff cannot alter the original first-message body or selected manifest', async t => {
  const f = fixture(t); f.manager.adoptReserved(f.intent, f.proof());
  assert.throws(() => f.manager.adoptReserved({ ...f.intent, text: 'Changed first query' }, f.proof()), /身份/);
  assert.throws(() => f.manager.adoptReserved({ ...f.intent, autoDirect: false }, f.proof()), /身份/);
  await until(() => f.puts.length === 2); assert.equal(f.posts, 0);
  assert.equal(f.store.getThread(threadId)[0].text, f.intent.text);
});

test('cancelling a held initial upload uses its existing outbox revision and cannot be revived by a queued handoff', async t => {
  const f = fixture(t); f.setReceipt(receiptFor(f.files, [], 'editing'));
  f.drafts.set(threadId, { text: 'New draft after creation' });
  f.manager.adoptReserved(f.intent, f.proof());
  await f.manager.actions(threadId).cancel(requestId);
  assert.equal(f.store.getThread(threadId)[0].status, 'cancelled');
  assert.equal(f.uploads.hasSubmission(threadId, requestId), false);
  assert.equal(f.drafts.get(threadId).text, 'New draft after creation');
  assert.equal(f.manager.adoptReserved(f.intent, f.proof(receiptFor(f.files))).status, 'cancelled');
  await setImmediate(); assert.equal(f.posts, 0); assert.equal(f.puts.length, 0);
});

test('uncertain original PUTs keep their selected File and only allow same-ID metadata checks', async t => {
  const puts = [], gets = [], f = fixture(t, stages(1), {
    upload: async (thread, item, owner) => { puts.push({ thread, item, owner }); throw Error('Synthetic lost PUT result'); },
    metadata: async (_thread, id) => { gets.push(id); throw Object.assign(Error('Synthetic not found'), { status: 404 }); },
  });
  f.manager.adoptReserved(f.intent, f.proof());
  await until(() => f.uploads.getSubmission(threadId, requestId)[0]?.status === 'unknown' && gets.length === 1);
  assert.equal(puts[0].item.file, f.files[0].file); assert.equal(puts[0].owner, requestId);
  await f.manager.actions(threadId).check(requestId);
  assert.equal(puts.length, 1); assert.deepEqual(gets, [f.files[0].id, f.files[0].id]); assert.equal(f.posts, 0);
  assert.equal(f.uploads.getSubmission(threadId, requestId)[0].file, f.files[0].file);
  assert.equal(f.uploads.getSubmission(threadId, requestId)[0].status, 'unknown');
});

test('the last App lease suspends adoption immediately and disposes selected bytes without a remote cancellation', async t => {
  const f = fixture(t), release = f.manager.retainOwner(); release();
  assert.throws(() => f.manager.adoptReserved(f.intent, f.proof()), /已关闭/);
  await setImmediate();
  assert.equal(f.uploads.hasSubmission(threadId, requestId), false);
  assert.equal(f.posts, 0); assert.equal(f.puts.length, 0); assert.equal(f.deletes.length, 0);
});

test('a reserved manifest cannot mark an unproven partial upload as ready or accepted', async t => {
  const f = fixture(t), incomplete = receiptFor(f.files);
  for (const value of [
    { ...incomplete, status: 'accepted' },
    { ...incomplete, status: 'pending' },
    { ...incomplete, uploadProgress: { ...incomplete.uploadProgress, status: 'ready' } },
    { ...incomplete, uploadProgress: { ...incomplete.uploadProgress, uploaded: 1 } },
  ]) assert.throws(() => f.manager.adoptReserved(f.intent, f.proof(value)), /回执/);
  assert.equal(f.manager.hasSubmission(threadId, requestId), false); assert.equal(f.puts.length, 0); assert.equal(f.posts, 0);
});
