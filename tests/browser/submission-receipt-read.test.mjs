import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHarness, engines, ids, refresh } from './fixture.mjs';
import { runScenario } from './scenario.mjs';
const results = [];
after(() => {
  const path = resolve(process.env.POCKET_SUBMISSION_READ_REPORT || '.local/qa/activity-and-send-2026-11-15/ui/receipt-browser.json');
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify({ scenarios: results }, null, 2));
});

const until = async predicate => {
  const deadline = Date.now() + 8000;
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error('Synthetic receipt state did not arrive');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

for (const engine of engines) {
  const name = 'an unknown send settles automatically from its original receipt without a user check or a replay';
  test(`${engine}: ${name}`, { timeout: 30000 }, () => runScenario({ engine, name,
    create: () => createHarness(engine),
    async run(h) {
      await h.addInitScript(() => {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        AbortSignal.timeout = ms => timeout(ms === 18000 ? 250 : ms);
      });
      const page = await h.open(); await page.getByText('已有的合成回复', { exact: true }).waitFor();
      const gate = h.pause('messages', { repeat: true });
      const input = page.getByRole('textbox', { name: '发送消息', exact: true });
      await input.fill('Synthetic unknown original query');
      await page.locator('.conversation-composer button[type="submit"]').click();
      await until(() => h.calls.some(call => call.method === 'POST' && call.action === 'messages'));
      const submitted = h.calls.find(call => call.method === 'POST' && call.action === 'messages');
      const row = page.locator(`article[data-query-id="${submitted.requestId}"]`);
      await until(async () => await row.getAttribute('data-query-state') === 'unknown');
      await input.fill('An independent draft after the unknown result');
      h.accept(ids.regular, submitted.requestId);
      // No native history echo is inserted: only the original receipt GET can
      // prove acceptance, and the user never clicks the verification control.
      await refresh(page);
      await until(async () => await row.getAttribute('data-query-state') === 'accepted');
      assert.ok(h.calls.some(call => call.method === 'GET' && call.action === `messages/${submitted.requestId}`));
      assert.equal(h.calls.filter(call => call.method === 'POST' && call.action === 'messages').length, 1);
      assert.equal(await page.locator(`[data-message-id="echo-${submitted.requestId}"]`).count(), 0);
      assert.equal(await input.inputValue(), 'An independent draft after the unknown result');
      assert.equal(await row.count(), 1);
      gate.release(); await page.waitForTimeout(100);
      assert.equal(await row.getAttribute('data-query-state'), 'accepted', 'The original late pending transport cannot undo acceptance');
      assert.equal(h.calls.filter(call => call.method === 'POST' && call.action === 'messages').length, 1);
    }, record: result => results.push(result),
  }));
}
