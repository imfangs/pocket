import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarness, engines, ids, refresh } from './fixture.mjs';

const originalId = 'a7100000-0000-4000-8000-000000000038';
const turnId = 'a7100000-0000-4000-8000-000000000040';
const caption = 'The original submission with two ordered files';
const files = ['a7100000-0000-4000-8000-000000000039', 'a7100000-0000-4000-8000-000000000041']
  .map((id, i) => ({
    id, name: `notes-${i}.txt`, mime: 'text/plain', size: 32, kind: 'file', sha256: String(i + 1).repeat(64),
    url: `/api/tasks/${ids.regular}/attachments/${id}`,
  }));
const manifest = files.map(attachment => ({
  id: attachment.id, name: attachment.name, mime: attachment.mime, size: attachment.size,
  status: 'uploaded', attachment,
}));
const original = {
  requestId: originalId, text: caption, status: 'unknown', nativeDelivery: 'queue-and-open', nativeStatus: 'unknown',
  attachmentUploads: manifest, uploadProgress: { total: files.length, uploaded: files.length, status: 'ready' },
};
const withdrawal = {
  originalRequestId: originalId, operationId: 'b9000000-0000-4000-8000-000000000006',
  status: 'not_dispatched', code: 'queue_unverified', expectedRevision: 1,
};
const accepted = { ...original, status: 'accepted', nativeStatus: 'accepted', turnId };
const missing = '暂未查到新的回执，可以稍后再核对。';
const mismatch = '回执与原消息不匹配，请稍后再核对。';
const cases = [
  { status: 200, json: original, feedback: '已核对，仍无法确认原会话是否收到这条消息。' },
  { status: 200, json: { requestId: originalId, status: 'not_found' }, feedback: missing },
  { status: 404, json: { error: 'No receipt' }, feedback: missing },
  { status: 503, json: { error: 'Service unavailable' }, feedback: '这次未能核对回执，可以重试。' },
  { status: 200, json: { ...accepted, requestId: turnId }, feedback: mismatch },
  { status: 200, json: { ...accepted, attachmentUploads: [...manifest].reverse() }, feedback: mismatch },
  { status: 200, json: accepted },
];

for (const engine of engines) for (const owner of ['outbox', 'submitted']) for (const afterWithdrawal of [false, true]) {
  const action = afterWithdrawal ? '核对原消息' : '核对状态';
  test(`${engine}: ${owner} attachment card reports each ${action} outcome for the original ordered files`, { timeout: 35000 }, async t => {
    const h = await createHarness(engine, { width: 390 });
    t.after(() => h.close());
    const withdrawalFields = afterWithdrawal ? { withdrawal } : {};
    h.patchHistory(ids.regular, { outbox: [{
      ...original, ...withdrawalFields, id: originalId, attachments: files, revision: 0, createdAt: Date.now() - 10000,
    }] });
    await h.route('**/codex-queue**', route => {
      assert.equal(route.request().method(), 'GET');
      const item = { requestId: originalId, text: caption, status: 'unknown', attachmentIds: files.map(f => f.id), ...withdrawalFields };
      return route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/codex-queue')
        ? { available: true, canWithdrawOwnQueued: true, canSendAndOpen: true, items: [item] } : item });
    });
    const path = `/api/tasks/${ids.regular}/messages/${originalId}`;
    let expected, gate, deepReads = 0;
    await h.route('**/messages/**', async route => {
      const request = route.request(), url = new URL(request.url());
      assert.equal(request.method(), 'GET');
      assert.equal(url.pathname, path);
      if (url.searchParams.get('depth') !== 'deep') return route.fulfill({ json: { ...original, ...withdrawalFields } });
      deepReads++;
      const response = expected;
      await gate.promise;
      return route.fulfill({ status: response.status, json: response.json });
    });

    const page = await h.open();
    const outbox = page.locator(`[data-outbox-id="${originalId}"]`);
    await outbox.waitFor();
    if (owner === 'submitted') {
      // A local reservation can leave the queue while its client card still owns the receipt.
      h.patchHistory(ids.regular, { outbox: [] });
      await refresh(page);
    }
    const card = owner === 'outbox' ? outbox : page.locator(`[data-submission-id="${originalId}"]`);
    const button = card.getByRole('button', { name: action, exact: true });
    await button.waitFor();
    const attached = page.locator(`article[data-query-id="${originalId}"] .attachment-card[data-attachment-id]`);
    const originalFiles = files.map(file => file.id);
    assert.deepEqual(await attached.evaluateAll(nodes => nodes.map(n => n.dataset.attachmentId)), originalFiles);
    const draft = page.getByRole('textbox', { name: '发送消息', exact: true });
    await draft.fill('An independent unsent draft');
    const writes = [];
    page.on('request', request => {
      const pathname = new URL(request.url()).pathname;
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && !pathname.endsWith('/sync')) writes.push(pathname);
    });
    for (const example of cases) {
      expected = example;
      gate = Promise.withResolvers();
      const requested = page.waitForRequest(request => new URL(request.url()).pathname === path && new URL(request.url()).search === '?depth=deep');
      const control = await button.elementHandle();
      let progress;
      try {
        await button.click();
        await requested;
        assert.ok(await control.isDisabled());
        progress = await card.innerText();
      } finally {
        gate.resolve();
      }
      if (example.feedback) {
        const result = card.getByText(example.feedback, { exact: true });
        await result.waitFor();
        assert.ok(await result.evaluate(el => Boolean(el.closest('[role="status"], [role="alert"], [aria-live="polite"]'))));
        assert.ok(await button.isEnabled());
        assert.equal(await card.getByText('原会话已接收', { exact: true }).count(), 0);
      } else {
        await card.getByText(afterWithdrawal ? '原会话已接收' : '已发送', { exact: true }).waitFor();
        assert.equal(await card.getByText(mismatch, { exact: true }).count(), 0);
      }
      assert.match(progress, /正在核对/);
      assert.equal(await draft.inputValue(), 'An independent unsent draft');
      assert.deepEqual(await attached.evaluateAll(nodes => nodes.map(n => n.dataset.attachmentId)), originalFiles);
    }
    assert.equal(deepReads, cases.length);
    assert.deepEqual(writes, []);
    assert.deepEqual(h.errors, []);
    assert.deepEqual(h.unexpected, []);
  });
}
