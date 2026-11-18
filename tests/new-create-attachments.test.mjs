import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { NavigatorStore } from '../server/store.mjs';
import { DesktopService } from '../server/desktop.mjs';
import { LifecycleService } from '../server/lifecycle.mjs';
import { MAX_ATTACHMENT_BYTES } from '../shared/attachment-limits.mjs';

const threadId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherThreadId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const creationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const uploadId = n => `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const textBytes = Buffer.from('Synthetic first message attachment');
const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const descriptor = (n = 1, bytes = textBytes, extra = {}) => ({ id: uploadId(n), name: `notes-${n}.txt`, size: bytes.length,
  mime: 'text/plain', ...extra });
const pngDescriptor = () => descriptor(2, pngBytes, { name: 'pixel.png', mime: 'image/png', sourceSha256: sha(pngBytes) });

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pocket-new-attachments-'));
  const state = { creates: 0, creators: [], calls: [], created: false, opens: 0 };
  let store, desktop, lifecycle;
  const source = () => ({ threads: [
    { id: otherThreadId, title: 'Independent fixture', cwd: directory, archived: false },
    ...(state.created ? [{ id: threadId, title: 'New fixture', cwd: directory, archived: false }] : []),
  ], projects: [], sourceInfo: {} });
  const initialize = () => {
    store = new NavigatorStore(directory); store.sync(source());
    desktop = new DesktopService(store, directory, async payload => {
      state.calls.push(structuredClone(payload));
      if (payload.operation === 'history') return { ok: true, source: 'desktop', resumeState: 'resumed', runtime: 'idle',
        canSend: true, queueReady: true, messages: [] };
      assert.equal(payload.operation, 'send');
      return { ok: true, turnId: 'synthetic-first-turn' };
    }, () => ({ source: 'rollout', runtime: 'unavailable', messages: [] }), {
      openThread: async () => { state.opens++; }, attachmentOptions: options,
    });
    lifecycle = new LifecycleService(store, desktop, directory, () => store.sync(source()), {
      locations: () => [{ id: 'fixture-location', label: 'Fixture', cwd: directory }],
      create: async payload => {
        state.creates++; state.creators.push(structuredClone(payload)); state.created = true;
        writeFileSync(payload.receiptPath, JSON.stringify({ requestId: payload.requestId, threadId }));
        return { status: 'created', threadId, verified: true, processStopped: true };
      }, tickMs: 100000,
    });
  };
  const stop = async () => {
    lifecycle.stop(); desktop.stopQueue();
    await Promise.allSettled([...desktop.uploadReservations.finalizing.values()]); store.close();
  };
  initialize();
  t.after(async () => { await stop(); rmSync(directory, { recursive: true, force: true }); });
  return {
    directory, state,
    get store() { return store; }, get desktop() { return desktop; }, get lifecycle() { return lifecycle; },
    input: (uploads = [descriptor()], extra = {}) => ({ requestId: creationId, locationId: 'fixture-location',
      initialAttachmentUploads: uploads, ...extra }),
    async start(input) {
      const initial = lifecycle.startCreate(input); await lifecycle.running.get(input.requestId);
      return { initial, settled: lifecycle.receipt(lifecycle.row(input.requestId)) };
    },
    async restart() { await stop(); initialize(); },
    upload(messageId, item, bytes = textBytes, target = threadId) {
      return desktop.attachments.uploadReserved(target, messageId, item.id, item.name, item.mime, Readable.from([bytes]));
    },
  };
}

test('new attachment capability and verified creation reserve the same durable first-message pipeline', async t => {
  const f = fixture(t), uploads = [descriptor(), pngDescriptor()], query = 'Synthetic initial query';
  assert.equal(f.lifecycle.options().supportsInitialAttachments, true);
  const { initial, settled } = await f.start(f.input(uploads, { initialQuery: query, autoDirect: true }));
  assert.equal(initial.initialMessage.status, 'not_queued');
  assert.equal(initial.initialMessage.uploadProgress, undefined);
  assert.equal(settled.status, 'succeeded'); assert.equal(settled.creationStatus, 'created');
  assert.notEqual(settled.initialMessage.requestId, creationId);
  assert.deepEqual(settled.initialMessage.uploadProgress, { total: 2, uploaded: 0, status: 'uploading', code: 'attachments_uploading' });
  assert.deepEqual(settled.initialMessage.attachmentUploads.map(({ status, ...item }) => item), uploads);
  assert.equal(settled.initialMessage.queueRevision, 0);
  assert.equal(f.desktop.outbox(threadId)[0].text, query);
  assert.equal(f.lifecycle.blocked.has(threadId), false);
  assert.equal(f.state.creates, 1);
  assert.equal(Object.hasOwn(f.state.creators[0], 'initialQuery'), false);
  assert.equal(Object.hasOwn(f.state.creators[0], 'initialAttachmentUploads'), false);
  assert.equal(JSON.stringify(settled).includes(query), false, 'Creation receipts do not expose stored message text');
  await f.desktop.processQueueForThread(threadId); f.desktop.connectForSubmission(threadId);
  assert.deepEqual(f.state.calls, [], 'An upload manifest cannot open, read or execute the native message');
  assert.equal(f.state.opens, 0);
});

test('a file-only first query uploads on the verified thread and dispatches all originals once', async t => {
  const f = fixture(t), files = [descriptor(), pngDescriptor()];
  const input = f.input(files, { autoDirect: true });
  const { settled } = await f.start(input), messageId = settled.initialMessage.requestId;
  assert.equal(JSON.parse(f.lifecycle.row(creationId).payload).initialQuery, '');
  assert.equal(f.desktop.outbox(threadId)[0].text, '');
  await f.upload(messageId, files[0]); await f.desktop.processQueueForThread(threadId);
  assert.equal(f.lifecycle.receipt(f.lifecycle.row(creationId)).initialMessage.uploadProgress.uploaded, 1);
  assert.deepEqual(f.state.calls, [], 'One of two uploaded files is not a partial first-message send');
  await assert.rejects(f.desktop.dispatchQueued(threadId, messageId, { expectedRevision: 0 }), error => error.status === 409);
  await f.upload(messageId, files[1], pngBytes);
  await f.desktop.uploadReservations.finalize(threadId, messageId);
  await f.desktop.processQueueForThread(threadId); await f.desktop.processQueueForThread(threadId);
  const after = await f.lifecycle.get(creationId);
  assert.equal(after.initialMessage.status, 'accepted'); assert.equal(after.initialMessage.uploadProgress.status, 'ready');
  const sends = f.state.calls.filter(value => value.operation === 'send');
  assert.equal(sends.length, 1); assert.equal(sends[0].requestId, messageId); assert.equal(sends[0].text, '');
  assert.equal(sends[0].attachments.length, 2);
  assert.deepEqual(sends[0].attachments.map(value => value.sha256), [sha(textBytes), sha(pngBytes)]);
  assert.equal(Object.hasOwn(sends[0], 'model'), false); assert.equal(Object.hasOwn(sends[0], 'cwd'), false);
  assert.equal(Object.hasOwn(sends[0], 'permissions'), false);
  assert.equal(JSON.stringify(after.initialMessage).includes('sourcePath'), false);
  for (const initialQuery of ['', ' \n ']) {
    const retry = f.lifecycle.startCreate({ ...input, initialQuery });
    assert.equal(retry.initialMessage.requestId, messageId);
  }
  assert.equal(f.state.creates, 1); assert.equal(f.desktop.outbox(threadId).length, 0);
});

test('initial manifests keep the existing sixteen-file and source-size admission boundaries', async t => {
  const f = fixture(t), files = Array.from({ length: 16 }, (_, index) => descriptor(index + 1));
  const { settled } = await f.start(f.input(files));
  assert.equal(settled.initialMessage.uploadProgress.total, 16);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM attachment_upload_claims').get().n, 16);
  await f.desktop.processQueueForThread(threadId); assert.deepEqual(f.state.calls, []);
  assert.throws(() => f.lifecycle.startCreate({ ...f.input([...files, descriptor(17)]), requestId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }), error => error.status === 400);
  assert.equal(f.state.creates, 1);
});

test('invalid file metadata is rejected before reserving a creator or first-message ledger', async t => {
  const f = fixture(t);
  const invalid = [[], null, {}, [descriptor(1, textBytes, { id: 'bad' })], [descriptor(), descriptor()],
    [descriptor(1, textBytes, { name: '../private.txt' })], [descriptor(1, textBytes, { name: 'invalid\nname.txt' })],
    [descriptor(1, textBytes, { size: MAX_ATTACHMENT_BYTES + 1 })], [descriptor(1, textBytes, { size: 0 })],
    [descriptor(1, textBytes, { mime: 'text/plain\nheader' })], [descriptor(1, textBytes, { sourceSha256: 'bad' })],
    [descriptor(1, textBytes, { path: '/private/file' })], [descriptor(1, textBytes, { file: {} })],
    [descriptor(1, textBytes, { status: 'uploaded' })], Array.from({ length: 17 }, (_, index) => descriptor(index + 1))];
  for (const files of invalid) assert.throws(() => f.lifecycle.startCreate(f.input(files)), error => error.status === 400);
  for (const initialQuery of [null, 42, {}, 'x'.repeat(16001)])
    assert.throws(() => f.lifecycle.startCreate(f.input([descriptor()], { initialQuery })), error => error.status === 400);
  assert.throws(() => f.lifecycle.startCreate({ requestId: creationId, locationId: 'fixture-location', initialQuery: '' }), error => error.status === 400);
  assert.equal(f.state.creates, 0);
  for (const table of ['lifecycle_operations', 'dispatches', 'outgoing_messages', 'attachment_upload_messages', 'attachment_upload_claims'])
    assert.equal(f.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
});

test('creation upload metadata respects this service owner\'s configured lower byte limit', async t => {
  const f = fixture(t, { maxBytes: 4 });
  assert.throws(() => f.lifecycle.startCreate(f.input([descriptor()])), error => error.status === 400);
  assert.equal(f.state.creates, 0);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM lifecycle_operations').get().n, 0);
});

test('restart and identical retries keep the creator, message identity and frozen upload manifest', async t => {
  const f = fixture(t), input = f.input([descriptor()], { initialQuery: 'Frozen first query', autoDirect: false });
  const { settled } = await f.start(input), messageId = settled.initialMessage.requestId;
  f.lifecycle.locations = () => [];
  for (let n = 0; n < 3; n++) assert.equal(f.lifecycle.startCreate(input).initialMessage.requestId, messageId);
  for (const change of [{ name: 'different.txt' }, { size: textBytes.length + 1 }, { sourceSha256: sha(textBytes) }])
    assert.throws(() => f.lifecycle.startCreate({ ...input, initialAttachmentUploads: [descriptor(1, textBytes, change)] }), error => error.status === 409);
  assert.throws(() => f.lifecycle.startCreate({ ...input, autoDirect: true }), error => error.status === 409);
  await f.restart(); const recovered = await f.lifecycle.get(creationId);
  assert.equal(recovered.initialMessage.requestId, messageId); assert.equal(recovered.initialMessage.uploadProgress.uploaded, 0);
  assert.equal(f.state.creates, 1); assert.equal(f.desktop.outbox(threadId).length, 1);
  await f.upload(messageId, descriptor()); await f.desktop.uploadReservations.finalize(threadId, messageId);
  await f.desktop.processQueueForThread(threadId);
  assert.equal((await f.lifecycle.get(creationId)).initialMessage.status, 'accepted');
  assert.equal(f.state.calls.filter(value => value.operation === 'send').length, 1);
});

test('unverified creation and stopping its recovery never reserve or upload a first message', async t => {
  const f = fixture(t), input = f.input([descriptor()], { initialQuery: 'Retained query' });
  f.lifecycle.create = async () => { f.state.creates++; return { status: 'unknown', threadId, code: 'create_unconfirmed' }; };
  const { settled } = await f.start(input);
  assert.equal(settled.status, 'unknown'); assert.equal(settled.creationStatus, undefined);
  assert.equal(settled.initialMessage.status, 'not_queued'); assert.equal(settled.initialMessage.uploadProgress, undefined);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM attachment_upload_messages').get().n, 0);
  await f.lifecycle.cancel(creationId); await f.lifecycle.tick();
  assert.equal(f.state.creates, 1); assert.deepEqual(f.state.calls, []);
});

test('crashes before and after initial upload reservation recover without running a second creator', async t => {
  for (const afterReserve of [false, true]) await t.test(afterReserve ? 'after durable reserve' : 'before reserve', async t => {
    const f = fixture(t), send = f.desktop.send.bind(f.desktop), input = f.input([descriptor()]);
    f.desktop.send = async (...args) => {
      if (afterReserve) await send(...args);
      f.lifecycle.stop(); throw new Error('Synthetic interruption');
    };
    const { settled } = await f.start(input), messageId = settled.initialMessage.requestId;
    assert.equal(settled.creationStatus, 'created'); assert.equal(settled.status, 'pending');
    await f.restart(); await f.lifecycle.tick();
    const recovered = await f.lifecycle.get(creationId);
    assert.equal(recovered.status, 'succeeded'); assert.equal(recovered.initialMessage.requestId, messageId);
    assert.equal(recovered.initialMessage.uploadProgress.uploaded, 0);
    assert.equal(f.state.creates, 1); assert.equal(f.desktop.outbox(threadId).length, 1);
    assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM attachment_upload_messages').get().n, 1);
  });
});

test('the first-message reservation cannot lend file ownership to another conversation', async t => {
  const f = fixture(t), item = descriptor();
  const { settled } = await f.start(f.input([item])), messageId = settled.initialMessage.requestId;
  await assert.rejects(f.upload(messageId, item, textBytes, otherThreadId), error => error.status === 409);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 0);
  assert.equal(f.lifecycle.receipt(f.lifecycle.row(creationId)).initialMessage.uploadProgress.uploaded, 0);
  await f.upload(messageId, item); await f.desktop.uploadReservations.finalize(threadId, messageId);
  assert.equal(f.desktop.getReceipt(threadId, messageId).uploadProgress.status, 'ready');
  assert.equal(f.desktop.getReceipt(otherThreadId, messageId).status, 'not_found');
});

test('cancelling the queued first upload remains cancelled through lifecycle reads and restart', async t => {
  const f = fixture(t), input = f.input([descriptor()]);
  const { settled } = await f.start(input), messageId = settled.initialMessage.requestId;
  f.desktop.cancelQueued(threadId, messageId, { expectedRevision: 0 });
  await f.restart(); await f.lifecycle.get(creationId); f.lifecycle.startCreate(input); await f.desktop.processQueueForThread(threadId);
  const result = f.lifecycle.receipt(f.lifecycle.row(creationId));
  assert.equal(result.status, 'succeeded'); assert.equal(result.initialMessage.status, 'cancelled');
  assert.equal(f.desktop.outbox(threadId).length, 0); assert.equal(f.state.creates, 1);
  assert.deepEqual(f.state.calls, []);
});
