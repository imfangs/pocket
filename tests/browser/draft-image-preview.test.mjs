import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, engines, ids } from './fixture.mjs';
import { syntheticPng, imageSha256 } from './helpers/synthetic-png.mjs';

const image = syntheticPng({ width: 48, height: 36 });
const secondImage = syntheticPng({ width: 36, height: 48, color: [180, 60, 70, 255] });
const attachmentRoute = /\/api\/(?:machines\/[^/]+\/)?tasks\/[^/]+\/attachments\/[^/?]+(?:\?.*)?$/;
const file = (name, buffer = image) => ({ name, mimeType: 'image/png', buffer });
const localImage = page => page.locator('.draft-attachments img[data-draft-local-preview]');
const wait = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function trackLocalUrls(h) {
  await h.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    window.localDraftImageUrls = { created: [], revoked: [] };
    URL.createObjectURL = blob => {
      const url = create(blob);
      if (blob instanceof File) window.localDraftImageUrls.created.push({ url, name: blob.name });
      return url;
    };
    URL.revokeObjectURL = url => { window.localDraftImageUrls.revoked.push(url); revoke(url); };
  });
}

async function imageReady(page, selector = '.draft-attachments img[data-draft-local-preview]') {
  await page.waitForFunction(selector => {
    const image = document.querySelector(selector);
    return image?.complete && image.naturalWidth > 0;
  }, selector);
}

for (const engine of engines) test(`${engine}: a selected image stays visible through upload failure and unknown without claiming an uploaded file`, { timeout: 30000 }, async () => {
  const h = await createHarness(engine, { width: 320 });
  const gate = wait();
  try {
    await trackLocalUrls(h);
    const page = await h.open();
    await page.route(/^blob:https:\/\/pocket\.test\//, route => route.continue());
    let uploads = 0, metadataReady = false, registeredReads = 0;
    const name = 'Selected-image_audit-first-revision_final-supplement.png';
    await page.route(attachmentRoute, async route => {
      const request = route.request(), url = new URL(request.url()), id = url.pathname.split('/').at(-1);
      if (request.method() === 'PUT') {
        uploads++;
        if (uploads === 1) await gate.promise;
        await route.fulfill({ status: uploads === 1 ? 422 : 502, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic upload did not complete.' }) });
      } else if (request.method() === 'GET' && url.searchParams.has('metadata')) {
        await route.fulfill({ status: metadataReady ? 200 : 409, contentType: 'application/json', body: JSON.stringify(metadataReady ? {
          id, name, size: image.length, mime: 'image/png', kind: 'image', sha256: imageSha256(image),
          sourceSha256: imageSha256(image), sourceSize: image.length, url: `/api/tasks/${ids.regular}/attachments/${id}`,
        } : { error: 'Synthetic upload result is still unknown.' }) });
      } else if (request.method() === 'GET') {
        registeredReads++;
        await route.fulfill({ status: 200, contentType: 'image/png', headers: { 'Cache-Control': 'no-store', 'X-Pocket-Machine': 'ged' }, body: image });
      } else if (request.method() === 'DELETE') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ removed: true }) });
      } else throw new Error('Unexpected image operation: ' + request.method());
    });
    const editor = page.locator('#user-query');
    await editor.fill('Keep this draft and selection.');
    await editor.evaluate(node => { window.draftPreviewEditor = node; node.setSelectionRange(5, 9); });
    await page.locator('[data-attachment-input]').setInputFiles(file(name));
    await imageReady(page);
    const card = page.locator('.draft-attachments .attachment-card');
    await page.locator('.draft-attachments [data-upload-status="uploading"]').waitFor();
    const localUrl = await localImage(page).getAttribute('src');
    assert.match(localUrl, /^blob:/);
    assert.equal(await card.locator('.attachment-name').textContent(), name);
    assert.equal(registeredReads, 0, 'Previewing a picker File cannot request a server file');
    assert.deepEqual(await editor.evaluate(node => ({ same: node === window.draftPreviewEditor, focused: document.activeElement === node,
      value: node.value, start: node.selectionStart, end: node.selectionEnd })),
      { same: true, focused: true, value: 'Keep this draft and selection.', start: 5, end: 9 });
    gate.resolve();
    await page.locator('.draft-attachments [data-upload-status="failed"]').waitFor();
    assert.equal(await localImage(page).getAttribute('src'), localUrl);
    assert.equal(await editor.evaluate(node => document.activeElement === node), true);
    await card.locator('.attachment-controls button').first().click();
    await page.locator('.draft-attachments [data-upload-status="unknown"]').waitFor();
    assert.equal(await localImage(page).getAttribute('src'), localUrl);
    assert.equal(await card.locator('.attachment-error').count(), 1);
    const controls = await card.locator('.attachment-controls button').evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect(); return { width: box.width, height: box.height };
    }));
    assert.ok(controls.every(box => box.width >= 44 && box.height >= 44));
    metadataReady = true;
    await card.locator('.attachment-controls button').first().click();
    await page.locator('.draft-attachments [data-upload-status="uploaded"]').waitFor();
    await localImage(page).waitFor({ state: 'detached' });
    await imageReady(page, '.draft-attachments img[data-registered-source]');
    assert.equal(uploads, 2, 'Checking unknown remains read-only');
    assert.ok(registeredReads > 0, 'Confirmed uploaded images still use their authenticated cache reader');
    assert.ok(await page.evaluate(url => window.localDraftImageUrls.revoked.includes(url), localUrl));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  } finally { gate.resolve(); await h.close(); }
});

for (const engine of engines) test(`${engine}: removing one local preview and leaving a thread release their own URLs without crossing image identity`, { timeout: 30000 }, async () => {
  const h = await createHarness(engine, { width: 390 });
  try {
    await trackLocalUrls(h);
    const page = await h.open();
    await page.route(/^blob:https:\/\/pocket\.test\//, route => route.continue());
    await page.route(attachmentRoute, async route => {
      assert.equal(route.request().method(), 'PUT');
      await route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic failure keeps the selected File.' }) });
    });
    await page.locator('[data-attachment-input]').setInputFiles([file('first-image.png'), file('second-image.png', secondImage)]);
    await page.locator('.draft-attachments [data-upload-status="failed"]').nth(1).waitFor();
    await imageReady(page);
    const cards = page.locator('.draft-attachments .attachment-card');
    const firstUrl = await cards.nth(0).locator('img').getAttribute('src');
    const secondUrl = await cards.nth(1).locator('img').getAttribute('src');
    assert.notEqual(firstUrl, secondUrl);
    assert.deepEqual(await cards.locator('img').evaluateAll(nodes => nodes.map(node => ({ width: node.naturalWidth, height: node.naturalHeight }))),
      [{ width: 48, height: 36 }, { width: 36, height: 48 }]);
    await cards.nth(0).locator('.attachment-controls button').last().click();
    await page.waitForFunction(url => window.localDraftImageUrls.revoked.includes(url), firstUrl);
    assert.equal(await cards.count(), 1);
    assert.equal(await cards.locator('.attachment-name').textContent(), 'second-image.png');
    assert.equal(await cards.locator('img').getAttribute('src'), secondUrl);
    assert.equal(await page.evaluate(url => window.localDraftImageUrls.revoked.includes(url), secondUrl), false);
    await page.locator('[data-inspector-close]').click();
    await page.locator('.conversation-live').waitFor({ state: 'detached' });
    await page.waitForFunction(url => window.localDraftImageUrls.revoked.includes(url), secondUrl);
    await page.locator(`[data-thread-id="${ids.empty}"]`).click();
    await page.locator('.conversation-live').waitFor();
    assert.equal(await localImage(page).count(), 0, 'A different thread never inherits the former picker File');
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  } finally { await h.close(); }
});

for (const engine of engines) test(`${engine}: an undecodable selected image falls back without changing attachment state or leaking its URL`, { timeout: 30000 }, async () => {
  const h = await createHarness(engine);
  try {
    await trackLocalUrls(h);
    const page = await h.open();
    await page.route(/^blob:https:\/\/pocket\.test\//, route => route.continue());
    await page.route(attachmentRoute, async route => {
      assert.equal(route.request().method(), 'PUT');
      await route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic image cannot be uploaded.' }) });
    });
    await page.locator('[data-attachment-input]').setInputFiles(file('undecodable.png', Buffer.from('This is not a PNG.')));
    const card = page.locator('.draft-attachments [data-upload-status="failed"]');
    await card.waitFor();
    await page.waitForFunction(() => window.localDraftImageUrls.created.length > 0 &&
      window.localDraftImageUrls.created.every(({ url }) => window.localDraftImageUrls.revoked.includes(url)));
    assert.equal(await localImage(page).count(), 0);
    assert.equal(await card.locator('.attachment-placeholder').count(), 1);
    assert.equal(await card.locator('.attachment-name').textContent(), 'undecodable.png');
    assert.equal(await card.locator('.attachment-controls button').count(), 2);
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  } finally { await h.close(); }
});
