import test from 'node:test';
import assert from 'node:assert/strict';
import { createSubmittedQueryStore, pendingSubmittedUpload, submittedQueryLabel } from '../src/submittedQueries.ts';

const thread = 'cancelled-upload-thread', requestId = 'original-upload-request';
const descriptor = { id: 'original-file-id', name: 'selected.png', size: 99, mime: 'image/png', status: 'unknown' };
const progress = code => ({ total: 1, uploaded: 0, status: 'failed', code });

function pendingCancellation(code) {
  const store = createSubmittedQueryStore();
  store.seed({ threadId: thread, requestId, text: 'Original immutable query', status: 'uploading',
    uploadProgress: { total: 1, uploaded: 0, status: 'uploading' }, attachmentUploads: [descriptor] });
  store.updateUpload(thread, requestId, { progress: progress(code), descriptors: [descriptor] });
  assert.equal(store.getThread(thread)[0].status, 'upload_failed');
  store.receipt(thread, { requestId, status: 'cancelled' });
  return store;
}

for (const code of ['attachment_cleanup_pending', 'attachment_recovery_pending']) {
  test(`${code}: repeated cancelled receipts cannot settle the local attachment work`, () => {
    const store = pendingCancellation(code), original = store.getThread(thread)[0];
    assert.equal(pendingSubmittedUpload(original), true);
    for (const status of ['uploading', 'ready', 'failed']) for (let repeat = 0; repeat < 2; repeat++) {
      store.receipt(thread, { requestId, status: 'cancelled', uploadProgress: {
        total: 1, uploaded: status === 'ready' ? 1 : 0, status, code: status === 'uploading' ? 'attachments_uploading' : undefined,
      } });
      const current = store.getThread(thread)[0];
      assert.equal(current.status, 'cancelled');
      assert.deepEqual(current.uploadProgress, progress(code), `${status} must not prove local cleanup or recovery finished`);
      assert.equal(pendingSubmittedUpload(current), true, 'The check/cancel recovery actions must remain available');
      assert.equal(current.attachmentUploads, original.attachmentUploads);
      assert.equal(current.text, original.text);
    }
  });

  test(`${code}: only explicit local completion releases attachment recovery after cancellation`, () => {
    const store = pendingCancellation(code);
    store.receipt(thread, { requestId, status: 'cancelled', uploadProgress: { total: 1, uploaded: 1, status: 'ready' } });
    assert.equal(pendingSubmittedUpload(store.getThread(thread)[0]), true);
    store.finishCancelledUpload(thread, requestId);
    const completed = store.getThread(thread)[0];
    assert.equal(completed.status, 'cancelled');
    assert.equal(completed.uploadProgress, undefined);
    assert.equal(completed.attachmentUploads, undefined);
    assert.equal(pendingSubmittedUpload(completed), false);
    assert.equal(submittedQueryLabel(completed), '已取消发送');
    store.receipt(thread, { requestId, status: 'cancelled', uploadProgress: { total: 1, uploaded: 0, status: 'uploading', code: 'attachments_uploading' } });
    assert.equal(pendingSubmittedUpload(store.getThread(thread)[0]), false, 'A later remote snapshot cannot reopen completed local recovery');
    assert.equal(submittedQueryLabel(store.getThread(thread)[0]), '已取消发送');
  });
}

test('the new preservation applies only to already cancelled local recovery and keeps accepted receipt behavior', () => {
  const store = createSubmittedQueryStore();
  store.seed({ threadId: thread, requestId, text: 'Original immutable query', status: 'uploading',
    uploadProgress: { total: 1, uploaded: 0, status: 'uploading' }, attachmentUploads: [descriptor] });
  store.updateUpload(thread, requestId, { progress: progress('attachment_cleanup_pending'), descriptors: [descriptor] });
  store.receipt(thread, { requestId, status: 'queued', uploadProgress: { total: 1, uploaded: 0, status: 'uploading', code: 'attachments_uploading' } });
  assert.equal(store.getThread(thread)[0].status, 'uploading');
  assert.equal(store.getThread(thread)[0].uploadProgress.code, 'attachments_uploading');
  store.receipt(thread, { requestId, status: 'accepted', uploadProgress: { total: 1, uploaded: 1, status: 'ready' } });
  store.receipt(thread, { requestId, status: 'cancelled', uploadProgress: progress('attachment_cleanup_pending') });
  store.receipt(thread, { requestId, status: 'accepted', uploadProgress: { total: 1, uploaded: 0, status: 'uploading', code: 'attachments_uploading' } });
  assert.equal(store.getThread(thread)[0].status, 'accepted');
  assert.deepEqual(store.getThread(thread)[0].uploadProgress, { total: 1, uploaded: 1, status: 'ready' });
  assert.equal(pendingSubmittedUpload(store.getThread(thread)[0]), false);
});
