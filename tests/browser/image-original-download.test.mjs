import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHarness, engines, ids, origin } from './fixture.mjs';
import { runScenario } from './scenario.mjs';
import { syntheticPng, imageSha256 } from './helpers/synthetic-png.mjs';

const results = [], startedAt = new Date().toISOString();
const reportPath = resolve(process.env.POCKET_IMAGE_ORIGINAL_REPORT || '.local/qa/browser-image-original-download/scenarios.json');
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify({ status: 'running', passed: false, startedAt, scenarios: [] }, null, 2) + '\n');
after(() => {
  const passed = results.length > 0 && results.every(result => result.passed);
  writeFileSync(reportPath, JSON.stringify({ status: passed ? 'passed' : 'failed', passed, startedAt,
    finishedAt: new Date().toISOString(), scenarios: results }, null, 2) + '\n');
});

const bodySrc = `/api/tasks/${ids.regular}/images/${'a'.repeat(64)}`;
const secondSrc = `/api/tasks/${ids.regular}/images/${'b'.repeat(64)}`;
const file = { name: 'Exact file image.jpg', url: `/api/tasks/${ids.regular}/files/${'c'.repeat(64)}` };
const fileSrc = file.url + '/image';
const attachmentId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const attachmentSrc = `/api/tasks/${ids.regular}/attachments/${attachmentId}`;
const firstPng = syntheticPng(), secondPng = syntheticPng({ color: [210, 90, 60, 255] });
const thumbnail = syntheticPng({ width: 160, height: 100 });
// The browser renders the real canonical JPEG, then downloads this opaque
// synthetic source payload unchanged. HEIC decoding belongs to backend tests.
const sourceHeic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(4), Buffer.from('mif1heic'), Buffer.from('synthetic-original-attachment-bytes')]);
const originalName = '原始照片 capture.heic', legacyName = '原始照片 capture.jpg';
const rowId = 'synthetic-original-gallery';
const row = page => page.locator(`[data-message-id="${rowId}"]`);
const viewer = page => page.locator('dialog[data-image-viewer]');
const downloadButton = page => viewer(page).locator('.image-viewer-download');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const words = locale => locale === 'en-US'
  ? { download: 'Download original image', close: 'Close Image', previous: 'Previous image', next: 'Next image', zoom: 'Zoom in Image' }
  : { download: '下载原图', close: '关闭图片', previous: '上一张图片', next: '下一张图片', zoom: '放大图片' };
const uploaded = jpeg => ({ id: attachmentId, name: originalName, kind: 'image', mime: 'image/jpeg', size: jpeg.length,
  sha256: imageSha256(jpeg), url: attachmentSrc, previewUrl: attachmentSrc + '?preview=1',
  previewSha256: imageSha256(thumbnail), previewMime: 'image/png', previewSize: thumbnail.length });
const message = extra => ({ id: rowId, role: 'assistant', phase: 'final', turnId: 'original-download-turn', timestamp: Date.now(), ...extra });
const bodyMessage = () => message({ text: '![first-original.png](/synthetic/first.png)', images: { '/synthetic/first.png': bodySrc } });
const fileMessage = () => message({ text: `[Original image](/synthetic/file.jpg)`, files: { '/synthetic/file.jpg': file } });
const uploadMessage = jpeg => message({ text: 'Synthetic uploaded source image.', attachments: [uploaded(jpeg)] });
const bodyAndUpload = jpeg => message({ text: '![first-original.png](/synthetic/first.png)', images: { '/synthetic/first.png': bodySrc }, attachments: [uploaded(jpeg)] });
const install = (h, messages, machine = 'ged') => {
  h.patchHistory(ids.regular, { messages }, machine); h.patchTranscript(ids.regular, { messages }, machine);
};

function mediaIdentity(url) {
  const match = /^\/api\/machines\/([^/]+)(\/.*)$/.exec(url.pathname);
  return { path: match ? '/api' + match[2] : url.pathname, query: url.search, machine: match?.[1] ?? 'ged' };
}
async function start(h, { messages = () => [bodyMessage()], media, otherMachine = false } = {}) {
  const page = await h.open(null), reads = [];
  await page.route(/^blob:https:\/\/pocket\.test\//, route => route.continue());
  const jpeg = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 1200; canvas.height = 800;
    const context = canvas.getContext('2d'); context.fillStyle = '#567899'; context.fillRect(0, 0, 1200, 800);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  }), 'base64');
  install(h, messages(jpeg)); if (otherMachine) install(h, messages(jpeg), 'wandou');
  await page.route(/\/api\/(?:machines\/[^/]+\/)?tasks\/[^/]+\/(?:images\/[a-f0-9]{64}|files\/[a-f0-9]{64}(?:\/image)?|attachments\/[a-f0-9-]{36})(?:\?.*)?$/, async route => {
    const record = { ...mediaIdentity(new URL(route.request().url())), method: route.request().method(), type: route.request().resourceType() };
    reads.push(record);
    assert.equal(record.method, 'GET', 'Image save is a read, never a message or lifecycle write');
    assert.ok([bodySrc, secondSrc, file.url, fileSrc, attachmentSrc].includes(record.path), 'Only supplied registered media may be requested');
    assert.ok(['', '?preview=1', '?original=1'].includes(record.query), 'Only the existing image or explicit original variant may be requested');
    if (media && await media({ route, record, reads, jpeg })) return;
    const original = record.path === attachmentSrc && record.query === '?original=1';
    const bytes = original ? sourceHeic : record.query === '?preview=1' ? thumbnail : record.path === bodySrc ? firstPng
      : record.path === secondSrc ? secondPng : jpeg;
    const mime = original ? 'image/heic' : record.query === '?preview=1' || [bodySrc, secondSrc].includes(record.path) ? 'image/png' : 'image/jpeg';
    await route.fulfill({ status: 200, contentType: mime, headers: { 'Cache-Control': 'no-store', 'X-Pocket-Machine': record.machine,
      'Content-Length': String(bytes.length), ...(original ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(originalName)}`,
        'X-Pocket-File-Sha256': sha(bytes), 'X-Pocket-Original-Available': '1' } : {}) }, body: bytes });
  });
  await page.goto(`${origin}/?machine=ged&task=${ids.regular}`); await row(page).waitFor();
  return { page, reads, jpeg };
}
async function ready(page, source) {
  await page.waitForFunction(source => {
    const image = document.querySelector('dialog[data-image-viewer] img[data-image-viewer-current]');
    return image?.complete && image.naturalWidth > 0 && image.style.visibility === 'visible'
      && (!source || image.getAttribute('data-registered-source') === source);
  }, source, { timeout: 4500 });
}
async function openBody(page) { await row(page).locator('.message-image-frame[aria-haspopup="dialog"]').first().click(); await ready(page, bodySrc); }
async function openUpload(page) { await row(page).locator('.attachment-card[aria-haspopup="dialog"]').click(); await ready(page, attachmentSrc); }
async function until(action, check = value => value, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (true) { const value = await action(); if (check(value)) return value; if (Date.now() >= deadline) throw new Error('Synthetic download condition did not settle'); await new Promise(done => setTimeout(done, 25)); }
}
async function downloaded(page, action) {
  const pending = page.waitForEvent('download', { timeout: 4000 });
  void pending.catch(() => {}); // An early UI failure still owns this waiter.
  await action();
  const download = await pending, stream = await download.createReadStream(), chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const bytes = Buffer.concat(chunks); return { name: download.suggestedFilename(), bytes, sha256: sha(bytes), failure: await download.failure() };
}
function flow(engine, locale, width, name, run) {
  test(`${engine}: ${locale} ${width}px ${name}`, { timeout: 25000 }, () => {
    const evidence = {};
    return runScenario({ engine, name: `${locale} ${width}px ${name}`, create: () => createHarness(engine, { locale, width }),
      run: h => run(h, evidence, locale), record: result => results.push({ ...result, evidence }) });
  });
}

for (const engine of engines) {
  for (const [locale, width] of [['zh-CN', 390], ['en-US', 320]]) {
    flow(engine, locale, width, 'cached body image downloads exact original bytes with compact translated controls', async (h, evidence) => {
      const { page, reads } = await start(h); const input = page.locator('.conversation-composer textarea');
      await input.fill('Unsent original-download draft'); await input.evaluate(element => { window.originalDownloadInput = element; element.setSelectionRange(2, 9); });
      await openBody(page); assert.equal(await downloadButton(page).getAttribute('aria-label'), words(locale).download);
      const before = reads.filter(value => value.path === bodySrc).length;
      const result = await downloaded(page, () => downloadButton(page).click());
      assert.equal(result.failure, null); assert.equal(result.sha256, sha(firstPng)); assert.match(result.name, /\.png$/i); assert.doesNotMatch(result.name, /[\r\n\\/]/);
      assert.equal(reads.filter(value => value.path === bodySrc).length, before, 'Saving a proven original Blob does not refetch its Mac bytes');
      evidence.controls = await viewer(page).locator('.image-viewer-zoom > button').evaluateAll(elements => elements.map(element => {
        const r = element.getBoundingClientRect(); return { label: element.getAttribute('aria-label'), left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      }));
      assert.equal(evidence.controls.length, 4);
      for (const box of evidence.controls) assert.ok(box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= width, JSON.stringify(box));
      for (let index = 1; index < evidence.controls.length; index++) assert.ok(evidence.controls[index - 1].right <= evidence.controls[index].left, 'Download and zoom touch targets do not overlap');
      await viewer(page).getByRole('button', { name: words(locale).zoom, exact: true }).click();
      await page.waitForFunction(() => Number(document.querySelector('dialog[data-image-viewer] img')?.getAttribute('data-scale')) > 1);
      await viewer(page).getByRole('button', { name: words(locale).close, exact: true }).click(); await viewer(page).waitFor({ state: 'detached' });
      assert.equal(await input.inputValue(), 'Unsent original-download draft');
      assert.equal(await input.evaluate(element => element === window.originalDownloadInput && element.selectionStart === 2 && element.selectionEnd === 9), true);
      evidence.saved = { name: result.name, sha256: result.sha256, bytes: result.bytes.length }; evidence.macReads = before;
    });
  }

  flow(engine, 'zh-CN', 390, 'file image preview downloads its exact image Blob and original filename', async (h, evidence) => {
    const { page, reads, jpeg } = await start(h, { messages: () => [fileMessage()] });
    await row(page).locator('.message-file-button[aria-haspopup="dialog"]').click(); await ready(page, fileSrc);
    const before = reads.length, result = await downloaded(page, () => downloadButton(page).click());
    assert.equal(result.failure, null); assert.equal(result.name, file.name); assert.equal(result.sha256, sha(jpeg));
    assert.equal(reads.length, before); assert.equal(reads.filter(value => value.path === file.url).length, 0, 'Viewer save reuses the exact image read rather than starting a separate file read');
    evidence.saved = { name: result.name, sha256: result.sha256 };
  });

  flow(engine, 'en-US', 320, 'uploaded HEIC downloads source bytes and legacy fallback keeps its actual JPEG format', async (h, evidence) => {
    let legacy = false;
    const { page, reads, jpeg } = await start(h, { messages: value => [uploadMessage(value)], media: async ({ route, record, jpeg }) => {
      if (!legacy || record.path !== attachmentSrc || record.query !== '?original=1') return false;
      await route.fulfill({ status: 200, contentType: 'image/jpeg', headers: { 'X-Pocket-Machine': record.machine, 'Cache-Control': 'no-store',
        'Content-Length': String(jpeg.length), 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(legacyName)}`,
        'X-Pocket-File-Sha256': sha(jpeg), 'X-Pocket-Original-Available': '0' }, body: jpeg }); return true;
    } });
    await openUpload(page); const source = await downloaded(page, () => downloadButton(page).click());
    assert.equal(source.failure, null); assert.equal(source.name, originalName); assert.equal(source.sha256, sha(sourceHeic)); assert.notEqual(source.sha256, sha(jpeg));
    legacy = true; const fallback = await downloaded(page, () => downloadButton(page).click());
    assert.equal(fallback.failure, null); assert.equal(fallback.name, legacyName); assert.equal(fallback.sha256, sha(jpeg));
    assert.equal(await viewer(page).locator('.image-viewer-download-error').count(), 0);
    await viewer(page).locator('.image-viewer-download-notice[role="status"]').waitFor();
    evidence.originalRequests = reads.filter(value => value.query === '?original=1').length; evidence.sourceSha256 = source.sha256; evidence.legacySha256 = fallback.sha256;
  });

  flow(engine, 'en-US', 320, 'while next picture loads Download saves the currently displayed frame', async (h, evidence) => {
    let held = false, release; const gate = new Promise(done => { release = done; });
    const { page, reads } = await start(h, { messages: jpeg => [bodyAndUpload(jpeg)], media: async ({ route, record, jpeg }) => {
      if (record.path !== attachmentSrc || record.query) return false;
      held = true; await gate; try { await route.fulfill({ status: 200, contentType: 'image/jpeg', headers: { 'X-Pocket-Machine': record.machine }, body: jpeg }); } catch { /* The retained test intentionally cancels this candidate before it is decoded. */ }
      return true;
    } });
    try {
      await openBody(page); await viewer(page).getByRole('button', { name: words('en-US').next, exact: true }).click(); await until(() => held);
      assert.equal(await viewer(page).getAttribute('data-gallery-requested-index'), '1');
      assert.equal(await viewer(page).locator('img[data-image-viewer-current]').getAttribute('data-registered-source'), bodySrc);
      const result = await downloaded(page, () => downloadButton(page).click()); assert.equal(result.sha256, sha(firstPng));
      assert.equal(reads.filter(value => value.query === '?original=1').length, 0, 'Pending next attachment does not become the download target');
      await page.keyboard.press('Escape'); await viewer(page).waitFor({ state: 'detached' }); release(); await page.waitForTimeout(50);
      evidence.savedDisplayedSha256 = result.sha256;
    } finally { release(); }
  });

  flow(engine, 'zh-CN', 390, 'permission and transient network failures stay local and explicit retry downloads once', async (h, evidence) => {
    let failure = 'permission';
    const { page } = await start(h, { messages: jpeg => [uploadMessage(jpeg)], media: async ({ route, record }) => {
      if (record.query !== '?original=1' || !failure) return false;
      if (failure === 'network') await route.abort('failed');
      else await route.fulfill({ status: 403, contentType: 'application/json', headers: { 'X-Pocket-Machine': record.machine }, body: JSON.stringify({ error: 'Synthetic source denied' }) });
      return true;
    } });
    const downloads = []; page.on('download', value => downloads.push(value)); await openUpload(page);
    for (const value of ['permission', 'network']) {
      failure = value; await downloadButton(page).click(); await viewer(page).locator('.image-viewer-download-error[role="alert"]').waitFor();
      await until(() => downloadButton(page).getAttribute('aria-busy'), value => value !== 'true');
      assert.equal(downloads.length, 0); await ready(page, attachmentSrc); assert.equal(await viewer(page).locator('.image-viewer-close').isEnabled(), true);
      assert.ok((await viewer(page).locator('.image-viewer-download-error').textContent()).trim());
    }
    failure = ''; const result = await downloaded(page, () => downloadButton(page).click()); assert.equal(result.sha256, sha(sourceHeic));
    assert.equal(downloads.length, 1); assert.equal(await viewer(page).locator('.image-viewer-download-error').count(), 0); evidence.explicitRetry = true;
  });

  flow(engine, 'zh-CN', 390, 'an original-download 401 removes authenticated image content without saving bytes', async (h, evidence) => {
    const { page } = await start(h, { messages: jpeg => [uploadMessage(jpeg)], media: async ({ route, record }) => {
      if (record.query !== '?original=1') return false;
      await route.fulfill({ status: 401, contentType: 'application/json', headers: { 'X-Pocket-Machine': record.machine }, body: JSON.stringify({ error: 'Synthetic auth expired' }) }); return true;
    } });
    const downloads = []; page.on('download', value => downloads.push(value));
    await openUpload(page); await downloadButton(page).click(); await page.locator('.access-screen input[type="password"]').waitFor();
    assert.equal(await viewer(page).count(), 0); assert.equal(downloads.length, 0); evidence.originalStatus = 401;
  });

  for (const change of ['close', 'gallery', 'authentication', 'machine']) {
    flow(engine, 'zh-CN', 390, `${change} change cancels a pending original download and discards its late response`, async (h, evidence) => {
      let held = false, release; const gate = new Promise(done => { release = done; });
      const { page } = await start(h, { messages: jpeg => [bodyAndUpload(jpeg)], otherMachine: change === 'machine', media: async ({ route, record }) => {
        if (record.path !== attachmentSrc || record.query !== '?original=1') return false;
        held = true; await gate; try {
          await route.fulfill({ status: 200, contentType: 'image/heic', headers: { 'X-Pocket-Machine': record.machine,
            'Content-Length': String(sourceHeic.length), 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(originalName)}`,
            'X-Pocket-File-Sha256': sha(sourceHeic), 'X-Pocket-Original-Available': '1' }, body: sourceHeic });
        } catch { /* Navigation/authentication may cancel an owned original read. */ } return true;
      } });
      const downloads = []; page.on('download', value => downloads.push(value));
      try {
        if (change === 'authentication') {
          await openBody(page); assert.equal(await downloadButton(page).isEnabled(), true);
          evidence.sameTickCachedRevocation = await page.evaluate(() => {
            const button = document.querySelector('dialog[data-image-viewer] .image-viewer-download');
            let clicks = 0; button.addEventListener('click', () => { clicks++; }, { once: true });
            const before = { connected: button.isConnected, disabled: button.disabled };
            window.dispatchEvent(new CustomEvent('navigator-auth-expired', { detail: { machine: 'ged' } }));
            const connectedAtClick = button.isConnected; button.click();
            return { before, connectedAtClick, clicks };
          });
          await page.locator('.access-screen input[type="password"]').waitFor();
          assert.equal(downloads.length, 0, 'A same-tick click cannot save the previously displayed cache Blob after its authorization was revoked');
          assert.equal(await viewer(page).count(), 0);
          await page.reload(); await row(page).waitFor();
        }
        await openUpload(page); await downloadButton(page).click(); await until(() => held);
        assert.equal(await downloadButton(page).getAttribute('aria-busy'), 'true');
        if (change === 'close') { await viewer(page).locator('.image-viewer-close').click(); await viewer(page).waitFor({ state: 'detached' }); }
        else if (change === 'gallery') { await viewer(page).locator('.image-viewer-previous').click(); await ready(page, bodySrc); }
        else if (change === 'authentication') {
          // This is the application's existing media/API expiry notification.
          // A separate original-GET401 flow verifies its real HTTP trigger.
          await page.evaluate(() => window.dispatchEvent(new CustomEvent('navigator-auth-expired', { detail: { machine: 'ged' } })));
          await page.locator('.access-screen input[type="password"]').waitFor(); assert.equal(await viewer(page).count(), 0);
        }
        else { await page.goto(`${origin}/?machine=wandou&task=${ids.regular}`); await row(page).waitFor(); assert.equal(await viewer(page).count(), 0); }
        release(); await page.waitForTimeout(120); assert.equal(downloads.length, 0, 'A retired original read never starts a browser download');
        if (change === 'gallery') {
          await ready(page, bodySrc); assert.equal(await viewer(page).locator('.image-viewer-download-error').count(), 0);
          await viewer(page).locator('.image-viewer-next').click(); await ready(page, attachmentSrc);
          assert.notEqual(await downloadButton(page).getAttribute('aria-busy'), 'true', 'Returning to the original frame retires its cancelled download progress');
          assert.equal(await downloadButton(page).isEnabled(), true, 'A cancelled A→B→A read must not leave Download permanently disabled');
          const retried = await downloaded(page, () => downloadButton(page).click());
          assert.equal(retried.sha256, sha(sourceHeic)); assert.equal(downloads.length, 1);
          evidence.reopenedSourceCanDownload = true;
        }
        evidence.retiredLateResult = true;
      } finally { release(); }
    });
  }
}
