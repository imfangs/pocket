import test from 'node:test';
import assert from 'node:assert/strict';
import { createCreationArrival } from '../src/creationArrival.ts';
import { createCreationAttachmentHandoff } from '../src/creationAttachmentHandoff.ts';

const createId = '11111111-1111-4111-8111-111111111111';
const threadId = '22222222-2222-4222-8222-222222222222';
const messageId = '33333333-3333-4333-8333-333333333333';
const file = { id: '44444444-4444-4444-8444-444444444444', name: 'fixture.txt', size: 3,
  mime: 'text/plain', kind: 'file', status: 'queued', file: new File(['abc'], 'fixture.txt', { type: 'text/plain' }) };
const input = { locationId: 'fixture', initialAttachmentUploads: [{ id: file.id, name: file.name, size: file.size, mime: file.mime }], autoDirect: true };
const operation = { requestId: createId, operation: 'create', status: 'succeeded', creationStatus: 'created', threadId,
  initialMessage: { requestId: messageId, status: 'queued', uploadProgress: { total: 1, uploaded: 0, status: 'uploading' },
    attachmentUploads: [{ ...input.initialAttachmentUploads[0], status: 'missing' }] } };

function setup(adoptReserved) {
  const arrival = createCreationArrival({ dismiss() {}, saveConfirmed() {} });
  arrival.remember(createId, input, undefined, [file], 'ged');
  const handoff = createCreationAttachmentHandoff({ draft: arrival.getDraft, releaseFiles: arrival.releaseAttachmentFiles,
    manager: { adoptReserved } });
  return { arrival, handoff };
}

test('creation Files stay local until verified thread and complete upload reservation arrive', async () => {
  let calls = 0;
  const { arrival, handoff } = setup(() => { calls++; });
  await handoff.observe({ ...operation, creationStatus: undefined });
  await handoff.observe({ ...operation, initialMessage: { requestId: messageId, status: 'not_queued' } });
  await handoff.observe({ ...operation, initialMessage: { ...operation.initialMessage, status: 'unknown' } });
  assert.equal(calls, 0); assert.equal(arrival.hasAttachmentFiles(), true);
  assert.equal(arrival.getDraft(createId).attachments[0].file, file.file);
});

test('background adoption transfers original Files and IDs once and retains only input metadata', async () => {
  const received = [];
  const { arrival, handoff } = setup((intent, proof) => { received.push({ intent, proof }); return proof.receipt; });
  await Promise.all([handoff.observe(operation), handoff.observe(operation)]);
  await handoff.observe(operation);
  assert.equal(received.length, 1);
  assert.equal(received[0].intent.threadId, threadId); assert.equal(received[0].intent.requestId, messageId);
  assert.equal(received[0].intent.files[0].id, file.id); assert.equal(received[0].intent.files[0].file, file.file);
  assert.equal(received[0].proof.machine, 'ged'); assert.equal(received[0].intent.text, '');
  assert.equal(arrival.hasAttachmentFiles(), false); assert.equal(arrival.getDraft(createId).attachments, undefined);
  assert.deepEqual(arrival.getDraft(createId).input, input);
});

test('failed ownership verification keeps local Files for a later same-ID readback', async () => {
  let reject = true, calls = 0;
  const { arrival, handoff } = setup(() => { calls++; if (reject) throw new Error('scope mismatch'); });
  await handoff.observe(operation);
  assert.equal(arrival.hasAttachmentFiles(), true); assert.equal(handoff.error(createId), 'scope mismatch');
  reject = false; await handoff.observe(operation);
  assert.equal(calls, 2); assert.equal(arrival.hasAttachmentFiles(), false); assert.equal(handoff.error(createId), undefined);
});

test('explicitly retired creation never uploads its abandoned Files', async () => {
  let calls = 0; const { arrival, handoff } = setup(() => { calls++; });
  arrival.retire(createId); await handoff.observe(operation);
  assert.equal(calls, 0); assert.equal(arrival.hasAttachmentFiles(), false);
});

test('cancelled creation never adopts a still-present queued first-message manifest', async () => {
  let calls = 0; const { arrival, handoff } = setup(() => { calls++; });
  await handoff.observe({ ...operation, status: 'cancelled' });
  assert.equal(calls, 0); assert.equal(arrival.hasAttachmentFiles(), true);
});

test('retirement between observing a receipt and its microtask cancels the local handoff', async () => {
  let calls = 0; const { arrival, handoff } = setup(() => { calls++; });
  const waiting = handoff.observe(operation); arrival.retire(createId); await waiting;
  assert.equal(calls, 0); assert.equal(arrival.hasAttachmentFiles(), false);
});

test('a newer cancellation invalidates scheduled adoption even before the input owner retires', async () => {
  let calls = 0; const { arrival, handoff } = setup(() => { calls++; });
  const waiting = handoff.observe(operation); await handoff.observe({ ...operation, status: 'cancelled' }); await waiting;
  assert.equal(calls, 0); assert.equal(arrival.hasAttachmentFiles(), true);
});

test('native first upload adopts its original route and selected files without reposting', async () => {
  const adopted=[];
  const { arrival, handoff }=setup((intent,proof)=>adopted.push({intent,proof}));
  const message={...operation.initialMessage,nativeDelivery:'queue-and-open'};
  await handoff.observe({...operation,initialMessage:message});
  assert.equal(adopted.length,1);assert.equal(adopted[0].intent.nativeDelivery,'queue-and-open');
  assert.equal(adopted[0].intent.text,'');assert.equal(adopted[0].intent.files[0].file,file.file);
  assert.equal(adopted[0].proof.receipt.requestId,messageId);assert.equal(arrival.hasAttachmentFiles(),false);
});

test('a cancelled first upload invalidates an in-flight handoff even when the conversation was successfully created', async () => {
  let calls=0;const {handoff}=setup(()=>{calls++;});
  const waiting=handoff.observe(operation);
  await handoff.observe({...operation,initialMessage:{...operation.initialMessage,status:'cancelled'}});
  await waiting;await handoff.observe(operation);
  assert.equal(calls,0);
});

test('a conflicting route readback holds a scheduled transfer until the original route is verified again',async()=>{
  let calls=0;const {arrival,handoff}=setup(()=>{calls++;});
  const native={...operation,initialMessage:{...operation.initialMessage,nativeDelivery:'queue-and-open'}};
  const scheduled=handoff.observe(native);
  await handoff.observe({...native,initialMessage:{...native.initialMessage,status:'unknown',code:'initial_message_conflict'}});
  await scheduled;assert.equal(calls,0);assert.equal(arrival.hasAttachmentFiles(),true);
  await handoff.observe(native);assert.equal(calls,1);assert.equal(arrival.hasAttachmentFiles(),false);
});
