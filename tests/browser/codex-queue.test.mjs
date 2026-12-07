import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, engines, ids, refresh } from './fixture.mjs';

const formInput = page => page.getByRole('textbox', { name: '发送消息', exact: true });
const queueAction = page => page.locator('.conversation-composer').getByRole('button', { name: '排队', exact: true });
const disconnected = { source: 'rollout', runtime: 'unavailable', canSend: false, canAttemptSend: false,
  connection: { status: 'failed', code: 'desktop_disconnected', checkedAt: Date.now() } };

for (const engine of engines) {
  test(`${engine}: an exact native echo wakes its receipt while a late first POST preserves the next submission`, { timeout: 25000 }, async t => {
    const h = await createHarness(engine, { width: 390 }); t.after(() => h.close());
    h.patchHistory(ids.regular, disconnected);
    const first = 'original queue message', second = 'another queue message', newer = 'new draft after both clicks';
    const turnId = 'a7100000-0000-4000-8000-000000000014';
    const received = [Promise.withResolvers(), Promise.withResolvers()];
    const replies = [Promise.withResolvers(), Promise.withResolvers()];
    const writes = [], reads = [];
    t.after(() => replies.forEach(gate => gate.resolve()));
    await h.route('**/codex-queue**', async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (req.method() === 'POST') {
        const body = req.postDataJSON(), index = writes.length;
        writes.push(body);
        assert.ok(index < 2, 'duplicate queue write');
        received[index].resolve(body);
        await replies[index].promise;
        return route.fulfill({ json: { ...body, status: 'native_queued' } });
      }
      if (path.endsWith('/codex-queue')) return route.fulfill({ json: { available: true, items: [] } });
      const requestId = path.split('/').at(-1);
      reads.push(requestId);
      assert.equal(requestId, writes[0].requestId);
      return route.fulfill({ json: { requestId, text: first, status: 'accepted', turnId } });
    });
    const page = await h.open(), input = formInput(page), button = page.locator('.conversation-composer button.primary');
    await input.fill(first); await queueAction(page).click();
    const a = await received[0].promise;
    const receipt = page.locator(`[data-codex-request="${a.requestId}"]`);
    await receipt.waitFor();
    h.seedThread(ids.regular, { messages: [{ id: 'saved-a', role: 'user', receiptEchoId: a.requestId, turnId, text: first }] });
    await refresh(page);
    await receipt.waitFor({ state: 'detached', timeout: 3500 });
    assert.deepEqual(reads, [a.requestId]);
    assert.equal(await input.inputValue(), '');
    await input.fill(second); await queueAction(page).click();
    const b = await received[1].promise;
    assert.notEqual(b.requestId, a.requestId);
    await input.fill(newer);
    const firstReply = page.waitForResponse(response => response.request().method() === 'POST' &&
      response.url().endsWith('/codex-queue') && response.request().postDataJSON().requestId === a.requestId);
    replies[0].resolve(); await (await firstReply).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await button.isDisabled(), true, 'the older reply unlocked a newer POST');
    assert.match(await button.innerText(), /提交中/);
    assert.equal(await receipt.count(), 0);
    replies[1].resolve(); await queueAction(page).waitFor();
    assert.equal(await input.inputValue(), newer);
    assert.deepEqual(writes.map(row => row.text), [first, second]);
    assert.deepEqual(h.errors, []);
  });

  test(`${engine}: a new text uses the native queue once and checks its receipt after a lost reply`, { timeout: 40000 }, async t => {
    const h = await createHarness(engine, { width: 375 }); t.after(() => h.close());
    // The previous native-queue service has no combined send/open capability.
    h.patchHistory(ids.regular, disconnected);
    const requests = [], reads = [], depths = []; let row, status = 'native_queued', available = true;
    const text = 'Only the original Codex queue should receive this';
    await h.route('**/codex-queue**', async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      const json = (value, code = 200) => route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(value) });
      if (req.method() === 'POST') {
        const input = req.postDataJSON(); requests.push(input);
        row = { ...input, status: 'native_queued' };
        return route.abort('failed'); // The backend persisted the original request; the browser lost the response.
      }
      if (path.endsWith('/codex-queue')) return json({ available, items: row ? [row] : [] });
      reads.push(path.split('/').at(-1)); depths.push(new URL(req.url()).searchParams.get('depth'));
      if (status === 'missing') return json({ error: 'No receipt' }, 404);
      row = { ...row, status, ...(status === 'accepted' ? { turnId: 'a7100000-0000-4000-8000-000000000007', text: '' } : {}) };
      return json(row);
    });
    const page = await h.open(); await page.getByText('已有的合成回复', { exact: true }).waitFor();
    const input = formInput(page); await input.fill(text);
    const action = queueAction(page); await action.waitFor();
    await input.dispatchEvent('compositionstart'); assert.equal(await action.isDisabled(), true);
    await input.dispatchEvent('compositionend'); await action.click();
    await page.getByText('Codex 队列回执待核对', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), text, 'An unconfirmed request keeps its original draft');
    assert.equal(requests.length, 1);
    assert.deepEqual(Object.keys(requests[0]).sort(), ['requestId','text']);
    assert.equal(requests[0].text, text); assert.match(requests[0].requestId, /^[a-f0-9-]{36}$/);
    const id = requests[0].requestId;
    const card = page.locator(`[data-codex-request="${id}"]`);
    await input.fill('An independent new draft');
    await card.getByRole('button', { name: '核对状态' }).click();
    await card.getByText('已加入 Codex 队列，等待桌面接收').waitFor();
    assert.equal(await input.inputValue(), 'An independent new draft');
    assert.ok(depths.includes('deep'), 'the receipt button asks for a deeper original-ID check');
    status = 'missing';
    await card.getByRole('button', { name: '核对状态' }).click();
    await card.getByText('暂未查到新的回执，可以稍后再核对。').waitFor();
    assert.equal(await card.getByText('原会话已接收').count(), 0);
    await input.fill('');
    available = false; // Receipts remain checkable with admission closed and across a page reload.
    await page.reload(); await card.getByText('已加入 Codex 队列，等待桌面接收').waitFor();
    await input.fill('Fresh text while disabled'); assert.equal(await queueAction(page).count(), 0);
    status = 'accepted'; await card.getByRole('button', { name: '核对状态' }).click();
    await card.getByText('原会话已接收').waitFor();
    await card.getByRole('button',{name:'完成核对'}).click();
    await input.fill(''); await page.reload();
    await page.getByText('已有的合成回复', { exact: true }).waitFor();
    assert.equal(await card.count(), 0, 'Reopening does not render old accepted receipts as extra conversation history');
    assert.equal(requests.length, 1); assert.ok(reads.length >= 3 && reads.every(value => value === id));
    assert.equal(h.calls.filter(call => call.method === 'POST' && (call.action === 'messages' || call.action.startsWith('outbox/'))).length, 0);
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  });

  test(`${engine}: a missing receipt keeps the first UUID after reopening and equal text can be submitted again after acceptance`, { timeout: 45000 }, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    h.patchHistory(ids.regular, disconnected);
    const text = 'Synthetic missing original', posts = [], checks = [], depths = [];
    let claim = null, deliver = false;
    await h.route('**/codex-queue**', async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (req.method() === 'POST') {
        const row = req.postDataJSON(); posts.push(row.requestId);
        if (!claim) { claim = row; return route.abort('failed'); }
        return reply({ ...row, status: 'native_queued' });
      }
      if (path.endsWith('/codex-queue')) return reply({ available: true, items: [] });
      depths.push(new URL(req.url()).searchParams.get('depth')); checks.push(path.split('/').at(-1));
      return deliver ? reply({ ...claim, status: 'accepted', turnId: 'a7100000-0000-4000-8000-000000000007', text: '' }) : reply({ error: 'No receipt' }, 404);
    });
    const page = await h.open(), input = formInput(page);
    await page.getByText('已有的合成回复', {exact:true}).waitFor();
    await input.fill(text); await queueAction(page).click();
    await page.getByText('Codex 队列回执待核对', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), text);
    // The user intentionally edits the ordinary draft before reloading.
    await input.fill(''); await page.reload();
    const card = page.locator(`[data-codex-request="${posts[0]}"]`);
    await card.waitFor(); await input.fill(text);
    await page.locator('.conversation-composer').getByRole('button', { name: '核对发送状态', exact: true }).click();
    await card.getByText('暂未查到新的回执，可以稍后再核对。').waitFor();
    assert.equal(posts.length, 1); assert.ok(checks.every(id => id === posts[0]));
    assert.ok(depths.includes('deep'), 'submitting identical unknown text checks deeply instead of posting');
    deliver = true;
    await card.getByText('原会话已接收').waitFor({ timeout: 25000 });
    assert.ok(depths.includes(null), 'automatic reconciliation keeps the shallow default');
    await card.getByRole('button',{name:'完成核对'}).click();
    await input.click(); assert.equal(await input.inputValue(),text);
    await queueAction(page).click(); await page.getByText('已加入 Codex 队列，等待桌面接收').waitFor();
    assert.equal(posts.length, 2); assert.notEqual(posts[1], posts[0]);
    assert.equal(await input.inputValue(), '');
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  });
}
