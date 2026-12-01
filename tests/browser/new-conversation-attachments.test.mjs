import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createHarness, engines, ids, origin } from './fixture.mjs';
import { runScenario } from './scenario.mjs';
import { syntheticPng } from './helpers/synthetic-png.mjs';

const results = [];
after(() => {
  const path = resolve(process.env.POCKET_NEW_CREATION_ATTACHMENT_REPORT || '.local/qa/new-conversation-attachments-2026-11-18/browser/results.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ scenarios: results }, null, 2) + '\n');
});
const image = { name: 'Synthetic first image.png', mimeType: 'image/png', buffer: syntheticPng({ width: 48, height: 36 }) };
const document = { name: 'Synthetic first document.md', mimeType: 'text/markdown', buffer: Buffer.from('# Synthetic attachment\nOnly test content.\n') };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const wait = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const until = async (check, label = 'Synthetic state did not settle') => {
  const deadline = Date.now() + 10000;
  while (!await check()) { if (Date.now() > deadline) throw Error(label); await new Promise(done => setTimeout(done, 20)); }
};
const words = locale => locale === 'en-US' ? { create: 'New conversation', send: 'Create and send', clear: 'Clear input', options: 'More settings' }
  : { create: '新建会话', send: '创建并发送', clear: '清空输入', options: '更多设置' };
const initialMessageId = id => {
  const hash = sha(Buffer.from(JSON.stringify(['pocket.initial-query.v1', id])));
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-${((parseInt(hash[16], 16) & 3) | 8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};

// One closed synthetic service adds this lifecycle only. Native creation and
// dispatch are not executed: their exact persistent receipt boundary is the
// seam under test. All unrelated APIs/static CSP remain in createHarness.
async function creationHarness(engine, { locale = 'zh-CN', width = 390, capability = true, unknownCreate = false, uploadOutcome, nativeDelivery = false, withdrawFirst = false } = {}) {
  let harness, operation = null, input = null, created = false, accepted = false, metadataReady = false, cancelled = false;
  const creationGate = wait(), operationReadGate = wait(), puts = [], calls = [], stored = new Map(), failures = [];
  const turnId = '55555555-5555-4555-8555-555555555555';
  let nativeQueued = false, withdrawal;
  let holdOperationRead = false;
  let openCreation = false, closing = false;
  const selected = new Map([[image.name, image], [document.name, document]]);
  const publicAttachment = (descriptor, bytes) => ({ id: descriptor.id, name: descriptor.name, size: bytes.length,
    mime: descriptor.mime, kind: descriptor.mime.startsWith('image/') ? 'image' : 'file', sha256: sha(bytes),
    sourceSha256: sha(bytes), sourceSize: bytes.length, url: `/api/tasks/${ids.empty}/attachments/${descriptor.id}` });
  const progress = () => {
    const attachmentUploads = (input?.initialAttachmentUploads ?? []).map(descriptor => ({ ...descriptor,
      status: stored.has(descriptor.id) ? 'uploaded' : puts.some(put => put.id === descriptor.id && put.outcome === 'failed') ? 'failed' : 'missing',
      ...(stored.has(descriptor.id) ? { attachment: stored.get(descriptor.id).metadata } : {}) }));
    const uploaded = attachmentUploads.filter(file => file.status === 'uploaded').length;
    return { attachmentUploads, uploadProgress: { total: attachmentUploads.length, uploaded,
      status: uploaded === attachmentUploads.length ? 'ready' : attachmentUploads.some(file => file.status === 'failed') ? 'failed' : 'uploading',
      ...(uploaded !== attachmentUploads.length ? { code: 'attachments_uploading' } : {}) } };
  };
  const firstReceipt = () => ({ requestId: initialMessageId(input.requestId), status: accepted ? 'accepted' : 'queued',
    ...(nativeDelivery ? { nativeDelivery: 'queue-and-open', ...(accepted ? { nativeStatus: 'accepted', turnId } :
      nativeQueued ? { nativeStatus: 'native_queued' } : {}) } : {}),
    ...progress(), ...(!accepted && !nativeQueued ? { queueRevision: 0, code: 'attachments_uploading' } : {}),
    ...(withdrawal ? {status:'cancelled',nativeStatus:undefined,withdrawal} : {}) });
  const creatorReceipt = () => cancelled ? { ...operation, status: 'cancelled' } : created ? { ...operation, status: 'succeeded', creationStatus: 'created', threadId: ids.empty,
    thread: harness.metadata(ids.empty), initialMessage: firstReceipt() } : operation;
  const queue = () => created && !accepted && !nativeQueued ? [{ id: firstReceipt().requestId, text: input.initialQuery ?? '', revision: 0,
    status: 'queued', autoDirect: input.autoDirect, createdAt: operation.createdAt,
    ...(nativeDelivery ? { nativeDelivery: 'queue-and-open' } : {}), attachments: [...stored.values()].map(value => value.metadata), ...progress() }] : [];
  const history = saved => ({ source: saved ? 'rollout' : 'desktop', resumeState: 'resumed', runtime: 'idle', canSend: !saved,
    canQueue: true, canAttemptSend: true, hint: '', checkedAt: Date.now(), messages: accepted ? [{ id: 'creation-echo', role: 'user',
      clientMessageId: firstReceipt().requestId, text: input.initialQuery ?? '', attachments: [...stored.values()].map(value => value.metadata),
      timestamp: Date.now(), turnId }] : [], outbox: queue(), hasMore: false,
    latestTurnId: accepted ? turnId : null, latestTurnStatus: accepted ? 'completed' : null,
    activeTurnId: null, pendingRequests: [], asyncQuestions: [], canStop: false, canCompact: false });
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store', 'X-Pocket-Machine': 'ged' }, body: JSON.stringify(body) });
  const launch = async options => {
    const browser = await ({ chromium, webkit })[engine].launch(options), newContext = browser.newContext.bind(browser);
    browser.newContext = async settings => {
      const context = await newContext(settings), register = context.route.bind(context);
      context.route = (pattern, handler) => register(pattern, async route => {
        const request = route.request(), url = new URL(request.url()), method = request.method();
        if (method === 'GET' && url.href.startsWith('blob:https://pocket.test/')) return route.continue();
        if (url.origin !== origin) return handler(route);
        const path = url.pathname.replace(/^\/api\/machines\/[^/]+\//, '/api/');
        const ours = ['/api/catalog', '/api/sync', '/api/tasks/create-options', '/api/tasks', '/api/task-operations'].includes(path)
          || path.startsWith('/api/task-operations/') || path.startsWith(`/api/tasks/${ids.empty}/`);
        if (!ours) return handler(route);
        const call = { method, path, at: Date.now() }; calls.push(call);
        try {
          if (path === '/api/catalog' || path === '/api/sync') return await json(route, {
            threads: [harness.metadata(ids.regular), ...(created ? [harness.metadata(ids.empty)] : [])], groups: [],
            projects: [{ id: 'fixture', name: '合成项目', paths: ['/synthetic'], order: 0 }], sourceError: null, csrfToken: 'synthetic-token',
            sourceInfo: { syncedAt: Date.now(), active: created ? 2 : 1, total: created ? 2 : 1, archived: 0,
              scope: 'synthetic', pocketRead: { available: true, scope: 'smoke-ged' } },
          });
          if (path === '/api/tasks/create-options') return await json(route, { available: true, ...(capability ? { supportsInitialAttachments: true } : {}),
            locations: [{ id: 'synthetic-location', label: '合成项目', cwd: '/synthetic', projectId: 'fixture', projectName: '合成项目' }] });
          if (path === '/api/tasks' && method === 'POST') {
            assert.equal(input, null, 'Creation is submitted once'); input = request.postDataJSON(); call.input = input;
            assert.equal(input.locationId, 'synthetic-location');
            assert.ok(Array.isArray(input.initialAttachmentUploads) && input.initialAttachmentUploads.length > 0 && input.initialAttachmentUploads.length <= 16);
            assert.equal(new Set(input.initialAttachmentUploads.map(file => file.id)).size, input.initialAttachmentUploads.length);
            for (const file of input.initialAttachmentUploads) assert.deepEqual(Object.keys(file).sort(), ['id', 'mime', 'name', 'size']);
            assert.equal(input.attachments, undefined, 'Browser Files never enter creation JSON');
            operation = { requestId: input.requestId, operation: 'create', status: unknownCreate ? 'unknown' : 'pending', createdAt: Date.now() };
            if (!unknownCreate && !openCreation) await creationGate.promise;
            return await json(route, creatorReceipt(), 202);
          }
          if (path === '/api/task-operations' && method === 'GET') return await json(route, { operations: operation ? [creatorReceipt()] : [] });
          if (operation && path === `/api/task-operations/${operation.requestId}/cancel` && method === 'POST') {
            cancelled = true; return await json(route, creatorReceipt());
          }
          if (operation && path === `/api/task-operations/${operation.requestId}` && method === 'GET') {
            const snapshot = creatorReceipt();
            if (holdOperationRead) await operationReadGate.promise;
            return await json(route, snapshot);
          }
          const action = path.split(`/api/tasks/${ids.empty}/`)[1];
          if (withdrawFirst && method === 'POST' && action?.endsWith('/withdraw')) {
            const originalRequestId=initialMessageId(input.requestId);
            assert.ok(nativeQueued && !withdrawal);
            assert.equal(action,'codex-queue/'+originalRequestId+'/withdraw');
            const body=request.postDataJSON();assert.deepEqual(Object.keys(body).sort(),['expectedRevision','operationId']);
            assert.equal(body.expectedRevision,8);assert.match(body.operationId,/^[0-9a-f-]{36}$/i);
            withdrawal={operationId:body.operationId,originalRequestId,status:'withdrawn'};
            return await json(route,withdrawal);
          }
          if (nativeDelivery && action?.startsWith('codex-queue') && method === 'GET') {
            const items = nativeQueued ? [{ requestId: firstReceipt().requestId, text: accepted ? '' : input.initialQuery ?? '',
              attachmentIds: input.initialAttachmentUploads.map(file => file.id), status: accepted ? 'accepted' : 'native_queued',
              ...(accepted ? {turnId} : {}), ...(withdrawFirst ? withdrawal ? {withdrawal} : {withdrawRevision:8} : {}), openStatus: 'requested' }] : [];
            return await json(route, action === 'codex-queue' ? {available: true, canSendAndOpen: true, ...(withdrawFirst ? {canWithdrawOwnQueued:true}:{}), items} : items[0] ?? {error: 'Missing receipt'});
          }
          if (nativeDelivery && method === 'POST' && ['send','codex-queue'].includes(action))
            throw Error('The upload worker owns native first-message submission');
          if (['history', 'transcript'].includes(action) && method === 'GET') return await json(route, history(action === 'transcript'));
          if (action?.startsWith('messages/') && method === 'GET') {
            assert.equal(action.slice(9), firstReceipt().requestId); return await json(route, firstReceipt());
          }
          if (action === 'messages' && method === 'POST') throw Error('A lifecycle-reserved first message must not be posted again');
          if (action?.startsWith('attachments/') && method === 'PUT') {
            assert.equal(created, true, 'Files have no upload scope before verified native creation');
            const id = action.slice(12), descriptor = input.initialAttachmentUploads.find(file => file.id === id);
            assert.ok(descriptor, 'The original selected upload ID is preserved');
            assert.equal(url.searchParams.get('requestId'), firstReceipt().requestId);
            assert.equal(url.searchParams.get('name'), descriptor.name);
            const known = selected.get(descriptor.name); assert.ok(known);
            const captured = request.postDataBuffer(), bytes = captured ?? known.buffer;
            assert.deepEqual(bytes, known.buffer); assert.equal(bytes.length, descriptor.size);
            const put = { id, name: descriptor.name, requestId: firstReceipt().requestId, gate: wait(), finished: false,
              bodyEvidence: captured ? 'captured-request-bytes' : 'selected-file-bytes-webkit-protocol' };
            puts.push(put); call.uploadId = id; call.requestId = put.requestId;
            const attempt = puts.filter(value => value.id === id).length;
            put.outcome = uploadOutcome?.(put, attempt) ?? 'hold';
            if (put.outcome === 'hold') await put.gate.promise;
            if (closing) return;
            if (put.outcome === 'failed') return await json(route, { error: 'Synthetic definite upload failure.' }, 422);
            if (put.outcome === 'unknown') return await json(route, { error: 'Synthetic uncertain upload.' }, 502);
            stored.set(id, { bytes, metadata: publicAttachment(descriptor, bytes) });
            return await json(route, stored.get(id).metadata);
          }
          if (action?.startsWith('attachments/') && method === 'GET') {
            const id = action.slice(12), descriptor = input.initialAttachmentUploads.find(file => file.id === id);
            if (url.searchParams.has('metadata')) {
              if (metadataReady && !stored.has(id)) { const known = selected.get(descriptor.name); stored.set(id, { bytes: known.buffer, metadata: publicAttachment(descriptor, known.buffer) }); }
              return await json(route, stored.has(id) ? stored.get(id).metadata : { error: 'Synthetic upload remains uncertain.' }, stored.has(id) ? 200 : 409);
            }
            assert.ok(stored.has(id)); return await route.fulfill({ status: 200, contentType: stored.get(id).metadata.mime,
              headers: { 'Cache-Control': 'no-store', 'X-Pocket-Machine': 'ged' }, body: stored.get(id).bytes });
          }
          if (action === 'attachments' && method === 'GET') return await json(route, { attachments: [] });
          return await handler(route);
        } catch (failure) { failures.push(failure.message); await json(route, { error: failure.message }, 500); }
        finally { call.finishedAt = Date.now(); const put = puts.find(value => value.id === call.uploadId && !value.finished); if (put) put.finished = true; }
      });
      return context;
    };
    return browser;
  };
  harness = await createHarness(engine, { locale, width, launch });
  const close = harness.close;
  harness.close = async () => { closing = true; creationGate.resolve(); operationReadGate.resolve(); puts.forEach(put => put.gate.resolve()); await close(); };
  return Object.assign(harness, { creationService: {
    calls, puts, failures, input: () => input, receipt: () => creatorReceipt(),
    completeCreation() { assert.ok(input); created = true; openCreation = true; harness.seedThread(ids.empty, { title: 'Synthetic attachment creation', messages: [] }); creationGate.resolve(); },
    releaseUploads() { puts.forEach(put => put.gate.resolve()); },
    metadataReady() { metadataReady = true; },
    holdReceiptRead() { holdOperationRead = true; },
    releaseReceiptRead() { holdOperationRead = false; operationReadGate.resolve(); },
    queueNative() { assert.ok(nativeDelivery); assert.equal(stored.size, input.initialAttachmentUploads.length); nativeQueued = true; },
    accept() { assert.equal(stored.size, input.initialAttachmentUploads.length); accepted = true; },
    safety() { assert.deepEqual(failures, []); assert.equal(calls.filter(call => call.method === 'POST' && call.path.endsWith('/messages')).length, 0); assert.equal(calls.filter(call => call.method === 'POST' && call.path === '/api/tasks').length, 1); },
  } });
}

async function openCreation(page, locale) {
  await page.getByRole('button', { name: words(locale).create, exact: true }).click();
  const dialog = page.locator('dialog.new-conversation-dialog'); await dialog.waitFor();
  await dialog.locator('[data-attachment-input]').waitFor({ state: 'attached' });
  return dialog;
}
const choose = (dialog, files) => dialog.locator('[data-attachment-input]').setInputFiles(files);
const submit = (dialog, locale) => dialog.getByRole('button', { name: words(locale).send, exact: true }).click();
const creationRow = page => page.locator(`[data-thread-id="${ids.empty}"]`);
async function imageReady(dialog) {
  await dialog.page().waitForFunction(() => { const image = document.querySelector('.creation-attachments img[data-draft-local-preview]'); return image?.complete && image.naturalWidth > 0; });
}
function flow(engine, locale, name, options, run) {
  test(`${engine}: ${locale} ${name}`, { timeout: 40000 }, () => runScenario({ engine, name: `${locale} ${name}`,
    create: () => creationHarness(engine, { locale, ...options }), run, record: value => results.push(value) }));
}

for (const engine of engines) {
  flow(engine, 'zh-CN', 'native file-only creation reports upload then Codex queue and accepted separately', { nativeDelivery: true }, async h => {
    const page=await h.open(null),dialog=await openCreation(page,'zh-CN'),service=h.creationService;
    await choose(dialog,[document]);await submit(dialog,'zh-CN');await until(()=>!!service.input());
    assert.equal(service.input().initialQuery,undefined);assert.equal(service.puts.length,0);
    service.completeCreation();await until(()=>service.puts.length===1);
    const row=creationRow(page);await row.getByText('上传中…',{exact:true}).waitFor();
    assert.equal(service.puts[0].id,service.input().initialAttachmentUploads[0].id);
    assert.equal(service.puts[0].requestId,service.receipt().initialMessage.requestId);
    service.releaseUploads();await until(()=>service.puts[0].finished);
    service.queueNative();await row.getByText('已入 Codex 队列',{exact:true}).waitFor();
    assert.equal(await row.getAttribute('data-creation-state'),'pending');
    service.accept();await until(async()=>await row.getAttribute('data-creation-state')==='confirmed');
    assert.equal(service.puts.length,1);service.safety();
  });
  flow(engine,'en-US','withdraw a newly created first attachment message by its message ID, not the creation ID',
    {nativeDelivery:true,withdrawFirst:true},async h=>{
      const service=h.creationService,page=await h.open(null),dialog=await openCreation(page,'en-US');
      await dialog.locator('#quick-create-query').fill('First message with an attachment');await choose(dialog,[document]);
      await submit(dialog,'en-US');await until(()=>!!service.input());service.completeCreation();
      await until(()=>service.puts.length===1);service.releaseUploads();await until(()=>service.puts[0].finished);
      service.queueNative();const firstId=service.receipt().initialMessage.requestId;
      assert.notEqual(firstId,service.input().requestId);assert.equal(service.puts[0].requestId,firstId);
      await creationRow(page).click();const action=page.getByRole('button',{name:'Withdraw',exact:true});
      await action.waitFor();assert.equal(await action.count(),1);
      const draft=page.locator('.conversation-composer textarea');await draft.fill('Keep the draft in the new chat');
      await action.click();await page.getByText('Withdrawn',{exact:true}).waitFor();
      assert.equal(await page.getByText('Withdrawn',{exact:true}).count(),1);assert.equal(await action.count(),0);
      assert.equal(await draft.inputValue(),'Keep the draft in the new chat');
      assert.equal(service.calls.filter(c=>c.method==='POST' && c.path.endsWith('/withdraw')).length,1);
      assert.equal(service.receipt().initialMessage.withdrawal.originalRequestId,firstId);
      assert.equal(service.puts.length,1);service.safety();
    });
  for (const locale of ['zh-CN', 'en-US']) {
    flow(engine, locale, 'mixed first attachments preview locally and upload in the background only after verified creation', {}, async h => {
      const page = await h.open(null), dialog = await openCreation(page, locale), service = h.creationService;
      await dialog.locator('#quick-create-query').fill('Synthetic first query with an image and a document.');
      await choose(dialog, [image, document]); await imageReady(dialog);
      assert.equal(await dialog.locator('.creation-attachments .attachment-card').count(), 2);
      assert.equal(service.puts.length, 0);
      const selectedIds = await dialog.locator('[data-attachment-id]').evaluateAll(nodes => nodes.map(node => node.dataset.attachmentId));
      await submit(dialog, locale); await until(() => !!service.input());
      await dialog.waitFor({ state: 'detached' });
      assert.equal(service.puts.length, 0, 'Closing the form cannot upload into a fake thread');
      assert.deepEqual(service.input().initialAttachmentUploads.map(file => file.id), selectedIds);
      const pendingRow = page.locator(`[data-creation-request-id="${service.input().requestId}"]`);
      await pendingRow.waitFor();
      assert.equal(await pendingRow.getAttribute('data-creation-state'), 'pending');
      assert.equal(await pendingRow.getAttribute('data-creation-action'), 'wait');
      assert.equal(await pendingRow.isDisabled(), true, 'An unverified creation is visible but cannot open an invented conversation');
      service.completeCreation(); await until(() => service.puts.length === 2);
      await creationRow(page).waitFor(); assert.equal(await creationRow(page).getAttribute('data-creation-state'), 'pending');
      service.releaseUploads(); await until(() => service.puts.every(put => put.finished)); service.accept();
      await until(async () => await creationRow(page).getAttribute('data-creation-state') === 'confirmed');
      assert.equal(service.input().initialQuery, 'Synthetic first query with an image and a document.');
      assert.notEqual(service.receipt().initialMessage.requestId, service.input().requestId);
      service.safety();
    });

    flow(engine, locale, 'file-only creation and clear text retain the selected files with compact mobile controls', { width: 320 }, async h => {
      const page = await h.open(null), dialog = await openCreation(page, locale), service = h.creationService;
      await dialog.locator('#quick-create-query').fill('Clear this text only.'); await choose(dialog, [image, document]);
      await dialog.getByRole('button', { name: words(locale).clear, exact: true }).click();
      assert.equal(await dialog.locator('#quick-create-query').inputValue(), '');
      assert.equal(await dialog.locator('.creation-attachments .attachment-card').count(), 2);
      assert.equal(await dialog.locator('.new-conversation-settings').getAttribute('open'), null);
      assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth));
      for (const button of [dialog.locator('.attachment-picker'), dialog.locator('.attachment-controls button').first(), dialog.getByRole('button', { name: words(locale).send, exact: true })]) {
        const box = await button.boundingBox(); assert.ok(box.width >= 44 && box.height >= 44);
      }
      const edges = await dialog.locator('.attachment-controls button').evaluateAll(buttons => buttons.map(button => {
        const box = button.getBoundingClientRect(), owns = (x, y) => document.elementFromPoint(x, y)?.closest('button') === button;
        return { width: box.width, height: box.height, left: owns(box.left + 1, box.top + box.height / 2),
          right: owns(box.right - 1, box.top + box.height / 2), bottom: owns(box.left + box.width / 2, box.bottom - 1) };
      }));
      assert.ok(edges.length === 2 && edges.every(edge => edge.width >= 44 && edge.height >= 44 && edge.left && edge.right && edge.bottom), 'Both image and file removals own their actual edges');
      const footerButton = dialog.getByRole('button', { name: words(locale).send, exact: true });
      await footerButton.scrollIntoViewIfNeeded();
      assert.equal(await footerButton.evaluate(button => { const box = button.getBoundingClientRect(); return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('button') === button; }), true);
      await submit(dialog, locale); await until(() => !!service.input()); service.completeCreation();
      await until(() => service.puts.length === 2); service.releaseUploads(); await until(() => service.puts.every(put => put.finished));
      assert.equal(service.input().initialQuery, undefined, 'File-only creation does not invent a model prompt');
      service.accept(); await creationRow(page).waitFor(); service.safety();
    });
  }

  flow(engine, 'zh-CN', 'unknown creation retains the original selected files and only an explicit receipt check resumes them', { unknownCreate: true }, async h => {
    const page = await h.open(null), dialog = await openCreation(page, 'zh-CN'), service = h.creationService;
    await choose(dialog, [image]); const originalId = await dialog.locator('[data-attachment-id]').getAttribute('data-attachment-id');
    await submit(dialog, 'zh-CN'); await dialog.waitFor({ state: 'detached' });
    await page.locator('[data-creation-action="review"]').click(); await page.locator('dialog.new-conversation-dialog').waitFor();
    assert.equal(await page.locator('.creation-attachments [data-attachment-id]').getAttribute('data-attachment-id'), originalId);
    assert.equal(service.puts.length, 0);
    assert.equal(service.calls.filter(call => call.path.startsWith('/api/task-operations/') && call.method === 'GET').length, 0);
    service.completeCreation(); await page.locator('dialog.new-conversation-dialog').getByRole('button', { name: '核对操作状态', exact: true }).click();
    await until(() => service.puts.length === 1); service.releaseUploads(); await until(() => service.puts[0].finished); service.safety();
  });

  flow(engine, 'zh-CN', 'stopping unknown recovery wins over a late created-thread upload manifest', { unknownCreate: true }, async h => {
    const page = await h.open(null), dialog = await openCreation(page, 'zh-CN'), service = h.creationService;
    await choose(dialog, [image, document]); await submit(dialog, 'zh-CN'); await dialog.waitFor({ state: 'detached' });
    await page.locator('[data-creation-action="review"]').click();
    const currentDialog = page.locator('dialog.new-conversation-dialog'); await currentDialog.waitFor();
    service.completeCreation(); service.holdReceiptRead();
    await currentDialog.getByRole('button', { name: '核对操作状态', exact: true }).click();
    await until(() => service.calls.some(call => call.method === 'GET' && call.path === `/api/task-operations/${service.input().requestId}` && !call.finishedAt));
    await currentDialog.getByRole('button', { name: '停止核对', exact: true }).click();
    await currentDialog.locator('.task-operation-status[data-status="cancelled"]').waitFor();
    service.releaseReceiptRead();
    await until(() => service.calls.some(call => call.method === 'GET' && call.path === `/api/task-operations/${service.input().requestId}` && call.finishedAt));
    assert.equal(await currentDialog.locator('.task-operation-status').getAttribute('data-status'), 'cancelled');
    assert.equal(service.puts.length, 0, 'A late positive receipt cannot revive cancelled file ownership');
    assert.equal(service.calls.filter(call => call.method === 'POST' && call.path.endsWith('/cancel')).length, 1);
    service.safety();
  });

  flow(engine, 'zh-CN', 'a definite first attachment upload failure retries the original upload without recreating or reposting the message', { uploadOutcome: (_put, attempt) => attempt === 1 ? 'failed' : 'ok' }, async h => {
    const page = await h.open(null), dialog = await openCreation(page, 'zh-CN'), service = h.creationService;
    await choose(dialog, [image]); await submit(dialog, 'zh-CN'); await until(() => !!service.input()); service.completeCreation();
    await until(() => service.puts.length === 1 && service.puts[0].finished); await creationRow(page).click();
    const row = page.locator(`article[data-query-id="${service.receipt().initialMessage.requestId}"]`); await row.waitFor();
    await row.getByRole('button', { name: '重试失败附件', exact: true }).click();
    await until(() => service.puts.length === 2 && service.puts[1].finished);
    assert.equal(service.puts[1].id, service.puts[0].id); service.accept(); service.safety();
  });

  flow(engine, 'zh-CN', 'an unknown upload is checked by its original metadata without repeating the upload or creation', { uploadOutcome: () => 'unknown' }, async h => {
    const page = await h.open(null), dialog = await openCreation(page, 'zh-CN'), service = h.creationService;
    await choose(dialog, [image]); await submit(dialog, 'zh-CN'); await until(() => !!service.input()); service.completeCreation();
    await until(() => service.puts.length === 1 && service.puts[0].finished); await creationRow(page).click();
    const row = page.locator(`article[data-query-id="${service.receipt().initialMessage.requestId}"]`); await row.waitFor();
    service.metadataReady(); await row.getByRole('button', { name: '核对状态', exact: true }).click();
    await until(() => service.receipt().initialMessage.uploadProgress.status === 'ready');
    assert.equal(service.puts.length, 1); service.accept(); service.safety();
  });

  flow(engine, 'zh-CN', 'new form enforces the existing sixteen-file and twenty-megabyte limits without uploading anything', {}, async h => {
    const page = await h.open(null), dialog = await openCreation(page, 'zh-CN'), service = h.creationService;
    const tiny = count => Array.from({ length: count }, (_, index) => ({ name: `Synthetic file ${index + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.from('x') }));
    await choose(dialog, tiny(17)); await dialog.locator('[role="alert"]').waitFor(); assert.equal(await dialog.locator('[data-attachment-id]').count(), 0);
    await choose(dialog, [{ name: 'Synthetic oversized file.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(20 * 1024 * 1024 + 1) }]);
    await dialog.locator('[role="alert"]').waitFor(); assert.equal(await dialog.locator('[data-attachment-id]').count(), 0);
    await choose(dialog, tiny(16)); assert.equal(await dialog.locator('[data-attachment-id]').count(), 16);
    assert.equal(await dialog.locator('.attachment-picker').isDisabled(), true); assert.equal(service.puts.length, 0);
    assert.equal(service.input(), null);
  });

  flow(engine, 'zh-CN', 'an older backend without first-attachment capability keeps text creation available and sends no new attachment schema', { capability: false }, async h => {
    const page = await h.open(null); await page.getByRole('button', { name: words('zh-CN').create, exact: true }).click();
    const dialog = page.locator('dialog.new-conversation-dialog'); await dialog.waitFor();
    await dialog.locator('#quick-create-query').fill('A normal text draft remains possible.');
    assert.equal(await dialog.locator('.attachment-picker').count(), 0);
    assert.equal(await dialog.getByRole('button', { name: words('zh-CN').send, exact: true }).isEnabled(), true);
    assert.equal(h.creationService.input(), null); assert.equal(h.creationService.puts.length, 0);
  });
}
