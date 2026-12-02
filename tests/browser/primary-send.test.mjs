import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, engines, ids } from './fixture.mjs';

const uuid = /^[a-f0-9-]{36}$/;
const editor = page => page.getByRole('textbox', { name: '发送消息', exact: true });
const primary = page => page.locator('.conversation-composer button.primary');
const offlineOwner = { source: 'rollout', runtime: 'unavailable', canSend: false, canAttemptSend: false, connection: { status: 'failed', code: 'desktop_disconnected', checkedAt: Date.now() } };

for (const engine of engines) {
  test(`${engine}: primary submit reaches the selected Mac before old desktop history resolves`, { timeout: 30000 }, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    h.patchHistory(ids.regular, offlineOwner); const history = h.pause('history', { repeat: true }); t.after(() => history.release());
    const posts = []; let probes = 0;
    await h.route('**/codex-queue', async route => {
      assert.equal(route.request().method(), 'GET'); probes++;
      await route.fulfill({ json: { available: true, canSendAndOpen: true, items: [] } });
    });
    await h.route('**/tasks/*/send', async route => {
      const req = route.request(); const body = req.postDataJSON(); assert.equal(req.method(), 'POST'); posts.push(body);
      await route.fulfill({ json: { requestId: body.requestId, text: body.text, status: 'native_queued' } });
    });
    const page = await h.open(); await page.getByText('已有的合成回复', { exact: true }).waitFor();
    const input = editor(page); const btn = primary(page);
    await input.fill('First ordinary text'); await btn.click();
    const firstPost = await page.waitForFunction(() => document.querySelector('[data-codex-request]'), null, { timeout: 3000 });
    assert.ok(firstPost); assert.equal(posts.length, 1); assert.ok(probes > 0 && probes <= 2);
    assert.equal(posts[0].intent, 'queue-and-open'); assert.match(posts[0].requestId, uuid);
    await input.fill('Second ordinary text'); await input.press('Shift+Enter'); await input.pressSequentially('more');
    await input.dispatchEvent('compositionstart'); await input.press('Enter'); assert.equal(posts.length, 1);
    await input.dispatchEvent('compositionend'); await input.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-codex-request]').length === 2);
    assert.equal(posts.length, 2); assert.notEqual(posts[1].requestId, posts[0].requestId); assert.match(posts[1].text, /Second ordinary text\nmore/);
    assert.equal(h.calls.some(call => call.action === 'messages' && call.method === 'POST'), false);
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  });
  test(`${engine}: a temporary probe error recovers without reopening and an older Mac can explicitly keep text locally`, {timeout:35000}, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    h.patchHistory(ids.regular, offlineOwner); h.patchHistory(ids.regular, offlineOwner, 'wandou');
    let probes = 0; const queued = [];
    await h.route('**/codex-queue', async route => {
      const req = route.request();
      if (new URL(req.url()).pathname.includes('/machines/wandou/')) return route.fallback();
      if (req.method() === 'POST') {
        const data = req.postDataJSON(); queued.push(data);
        return route.fulfill({json:{...data,status:'native_queued'}});
      }
      probes++;
      return probes === 1 ? route.fulfill({status:503,json:{error:'Transient probe failure'}})
        : route.fulfill({json:{available:true,items:[]}});
    });
    const page=await h.open(); await editor(page).fill('Recover after temporary failure');
    await primary(page).getByText('发送',{exact:true}).waitFor();
    await primary(page).click(); await page.locator('[data-codex-request]').waitFor();
    assert.equal(queued.length,1); assert.equal(probes,2);
    assert.equal(h.calls.some(c=>c.action==='messages' && c.method==='POST'), false);
    const old=await h.open(ids.regular,'wandou'); await editor(old).fill('Only store this after an explicit click');
    await primary(old).getByText('留在 Pocket 待发',{exact:true}).waitFor();
    await old.locator('.conversation-composer').evaluate(form=>form.requestSubmit());
    assert.equal(h.calls.some(c=>c.action==='messages' && c.method==='POST'), false);
    const sent=old.waitForRequest(request=>request.method()==='POST' && new URL(request.url()).pathname.endsWith('/messages'));
    await primary(old).click();
    assert.equal((await sent).postDataJSON().enqueue,true); assert.equal(queued.length,1);
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  });
  test(`${engine}: a fresh original owner can send before a slow probe and unavailable queue delivery can be checked manually`, {timeout:35000}, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    h.patchHistory(ids.empty, offlineOwner);
    let release; const pending = new Promise(done => { release = done; }); t.after(() => release());
    let allowQueue = false, checks = 0;
    await h.route('**/codex-queue', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.includes(ids.regular)) { await pending; return route.fulfill({json:{available:true,items:[]}}); }
      checks++; return route.fulfill({json:{available:allowQueue,items:[]}});
    });
    const live = await h.open(); await editor(live).fill('Direct to a fresh live owner');
    const direct = live.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/messages'));
    await primary(live).getByText('发送',{exact:true}).waitFor(); await primary(live).click();
    const body = (await direct).postDataJSON(); assert.equal(body.enqueue, undefined); assert.equal(body.text,'Direct to a fresh live owner');
    release();
    const cold = await h.open(ids.empty); const input = editor(cold); await input.fill('Preserve this while rechecking');
    await primary(cold).getByText('留在 Pocket 待发',{exact:true}).waitFor();
    allowQueue = true; await cold.getByRole('button',{name:'重试发送连接',exact:true}).click();
    await primary(cold).getByText('发送',{exact:true}).waitFor();
    assert.equal(checks, 2); assert.equal(await input.inputValue(),'Preserve this while rechecking');
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  });
}

for (const engine of engines) {
  test(`${engine}: an unconfirmed native send after reload checks its original UUID across live and Pocket-only routes`, {timeout:40000}, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    h.patchHistory(ids.regular, offlineOwner);
    const text = 'Retain this original intent while the old owner reconnects';
    const nativePosts = [], receiptReads = [];
    let phase='send'; let releaseList;
    const listBlocked=new Promise(resolve=>{releaseList=resolve;}); t.after(releaseList);
    await h.route('**/codex-queue**', async route => {
      const tail=new URL(route.request().url()).pathname.split('/').at(-1);
      if (tail !== 'codex-queue') {
        receiptReads.push(tail);
        return route.fulfill({status:404,json:{error:'No conclusive receipt'}});
      }
      if (phase==='live') await listBlocked;
      if (phase==='pocket') return route.fulfill({status:404,json:{error:'Older API'}});
      return route.fulfill({json:{available:true,canSendAndOpen:true,items:[]}});
    });
    await h.route('**/tasks/*/send',async route=>{
      nativePosts.push(route.request().postDataJSON());await route.abort('failed');
    });
    const page=await h.open();const input=editor(page);
    await input.fill(text);await primary(page).getByText('发送',{exact:true}).click();
    await page.getByText('Codex 队列回执待核对',{exact:true}).waitFor();
    assert.equal(nativePosts.length,1);const id=nativePosts[0].requestId;
    const saved = await page.evaluate(requestId => [localStorage, sessionStorage].flatMap(storage =>
      Object.entries(storage).filter(([key]) => key.startsWith('pocket.codex-queue.receipt.v1:') && key.endsWith(':' + requestId))
    ), id);
    assert.equal(saved.length, 1);
    assert.match(saved[0][1], /^[1-9]\d*:[a-f0-9]{64}$/);
    assert.ok(!saved[0].join('').includes(text));
    // A new view has only the request fingerprint. Its original owner is live before the queue list arrives.
    await input.fill('');phase='live';h.patchHistory(ids.regular,{});await page.reload();
    await input.fill(text);const before=receiptReads.length;
    await primary(page).getByText('发送',{exact:true}).click();
    await page.locator(`[data-codex-request="${id}"]`).getByText('暂未查到新的回执，可以稍后再核对。').waitFor();
    assert.ok(receiptReads.length>before);assert.equal(h.count('messages'),0);
    // Now it can only keep text locally. The explicit button still checks the old UUID before storing new work.
    releaseList();await input.fill('');phase='pocket';h.patchHistory(ids.regular,offlineOwner);await page.reload();await input.fill(text);
    const count=receiptReads.length;
    await primary(page).getByText('留在 Pocket 待发',{exact:true}).click();
    await page.locator(`[data-codex-request="${id}"]`).getByText('暂未查到新的回执，可以稍后再核对。').waitFor();
    assert.ok(receiptReads.length>count);assert.ok(receiptReads.every(value=>value===id));assert.equal(await input.inputValue(),text);
    assert.equal(nativePosts.length,1);assert.equal(h.count('messages'),0);assert.deepEqual(h.unexpected,[]);assert.deepEqual(h.errors,[]);
  });
}

for (const engine of engines) {
  test(`${engine}: mobile chat info can open an already queued conversation without sending or retrying the legacy connection`, {timeout:30000}, async t => {
    const h=await createHarness(engine); t.after(()=>h.close());
    await h.addInitScript(()=>Object.defineProperty(navigator,'platform',{configurable:true,get:()=> 'iPhone'}));
    h.patchHistory(ids.regular, offlineOwner); const calls=[];
    const items=['not_attempted','skipped','unknown'].map((openStatus,i)=>({requestId:`a7100000-0000-4000-8000-00000000000${i+4}`,text:`Saved ${openStatus}`,status:'native_queued',openStatus}));
    await h.route('**/codex-queue',route=>route.fulfill({json:{available:true,canSendAndOpen:true,items}}));
    await h.route('**/api/open/*',route=>{
      calls.push(route.request().postDataJSON());
      return route.fulfill({json:{status:'open_requested',thread:h.metadata(),connection:{status:'idle'}}});
    });
    const page=await h.open();const hint=page.getByText('点会话标题，在「会话信息」中选「在 Mac 打开」。无需重发。',{exact:true});
    await hint.first().waitFor();assert.equal(await hint.count(),3);assert.equal(calls.length,0);
    await page.locator('.inspector-title-trigger').click();await page.getByRole('dialog').getByRole('button',{name:'在 Mac 打开',exact:true}).click();
    await page.getByText('已请求在 Mac 打开',{exact:true}).waitFor();
    assert.deepEqual(calls,[{intent:'open-only'}]);assert.equal(h.count('messages'),0);
    assert.equal(await page.getByText('已加入 Codex 队列，等待桌面接收',{exact:true}).count(),3);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
}
