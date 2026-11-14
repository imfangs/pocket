import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createHarness, engines, ids, refresh } from './fixture.mjs';
import { runScenario } from './scenario.mjs';

const results = [];
after(() => {
  const path = resolve(process.env.POCKET_ACTION_AGE_REPORT || '.local/qa/action-age/browser.json');
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify({ scenarios: results }, null, 2) + '\n');
});
const toggle = page => page.locator('.conversation-activity-toggle');
const primary = page => page.locator('.conversation-activity-primary');
const reply = page => page.locator('.conversation-activity-reply');
const actionTime = (text, locale, minutes) => locale === 'zh-CN'
  ? text.includes(`${minutes}分钟未见新动作`)
  : text === `No new activity for ${minutes}m`;
const assertReadOnly = h => assert.equal(h.calls.filter(call => call.method !== 'GET' && call.path !== '/api/sync').length, 0);
const openDetails = async page => {
  await toggle(page).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.conversation-activity-summary').count(), 0);
  assert.equal(await toggle(page).evaluate(button => button.parentElement.getBoundingClientRect().height), 20);
  assert.deepEqual(await toggle(page).evaluate(button => { const r = button.getBoundingClientRect(); return [r.width, r.height]; }), [44, 44]);
  await toggle(page).click();
  await primary(page).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
};
const detailsGeometry = async page => {
  const value = await toggle(page).evaluate(button => {
    const node = button.parentElement;
    const box = element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom,
      width: r.width, height: r.height, centerX: (r.left + r.right) / 2, centerY: (r.top + r.bottom) / 2 }; };
    const parent = box(node), dots = box(node.querySelector('.conversation-working-dots')),
      text = box(node.querySelector('.conversation-activity-summary')), details = box(node.querySelector('.conversation-activity-details')),
      check = box(node.querySelector('.conversation-activity-check')), hit = box(button);
    const lines = [...node.querySelectorAll('.conversation-activity-primary,.conversation-activity-reply')].map(element => ({
      ...box(element), overflow: element.scrollWidth > element.clientWidth,
    }));
    return { parent, dots, text, details, check, hit, lines, overflow: node.scrollWidth > node.clientWidth,
      overlap: hit.left < check.right && hit.right > check.left && hit.top < check.bottom && hit.bottom > check.top };
  });
  assert.equal(value.overflow, false, JSON.stringify(value));
  assert.equal(value.parent.height, 64, JSON.stringify(value));
  assert.ok(value.text.top >= value.dots.bottom + 4, 'Details belong beneath the visible dots: ' + JSON.stringify(value));
  assert.ok(Math.abs(value.details.centerX - value.parent.centerX) <= 1, 'The lower row remains centred: ' + JSON.stringify(value));
  assert.ok(Math.abs(value.text.centerY - value.check.centerY) <= 1, 'Text and refresh share the lower row: ' + JSON.stringify(value));
  assert.equal(value.overlap, false, 'The two touch targets must not cross: ' + JSON.stringify(value));
  assert.deepEqual([value.hit.width, value.hit.height], [44, 44]);
  assert.ok(value.check.width >= 44 && value.check.height >= 44, JSON.stringify(value));
  assert.ok(value.text.height <= 40 && value.details.height <= 44, JSON.stringify(value));
  assert.ok(value.lines.every(line => !line.overflow && line.left >= value.parent.left - 1 && line.right <= value.parent.right + 1),
    'Every visible line fits at 320px: ' + JSON.stringify(value));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'The page remains within the narrow viewport');
  return value;
};
const nativeRefresh = async (page, h) => {
  const before = h.count('history');
  const response = page.waitForResponse(response => /\/history(?:\?|$)/.test(new URL(response.url()).pathname) && response.status() === 200);
  await refresh(page); await response;
  assert.ok(h.count('history') > before, 'The existing native GET supplies the new sample');
};

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) test(`${engine}/${locale}: reasoning and read timestamps do not reset the action-age display`, { timeout: 30000 },
  () => runScenario({ engine, name: `${locale}: stable action age beside a distinct last reply`,
    create: () => createHarness(engine, { width: 320, locale }),
    run: async h => {
      const at = Date.now(), timing = { turnId: 'initial', status: 'inProgress', startedAt: at - 30 * 60000, durationMs: null, observedAt: at };
      h.seedThread(ids.regular, { messages: [{ id: 'old-reply', role: 'assistant', phase: 'commentary', text: '合成的已知回复',
        timestamp: at - 23 * 60000, turnId: 'initial' }] });
      h.setRuntime(ids.regular, 'running');
      const activity = { turnId: 'initial', lastActionAt: at - 18 * 60000, lastMessageAt: at - 23 * 60000,
        lastEventAt: at - 4000, activeOperation: null };
      h.patchHistory(ids.regular, { turnTiming: timing, runtimeActivity: activity });
      const page = await h.open(); await openDetails(page);
      assert.equal(await primary(page).count(), 1, 'The expanded primary line must identify action age, not reasoning recency');
      const first = await primary(page).textContent();
      assert.ok(actionTime(first, locale, 18), first);
      assert.ok((await reply(page).textContent()).includes('23'), 'Last visible reply age is separately reviewable');
      h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: at + 60000 },
        runtimeActivity: { ...activity, lastEventAt: at + 60000 - 1000 } });
      await nativeRefresh(page, h);
      await primary(page).filter({ hasText: locale === 'zh-CN' ? '19分钟未见新动作' : 'No new activity for 19m' }).waitFor();
      assert.ok(actionTime(await primary(page).textContent(), locale, 19), 'A new read or reasoning event ages the retained action clock without resetting it');
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        await detailsGeometry(page);
      }
      h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: at + 2 * 60000 },
        runtimeActivity: { ...activity, lastEventAt: at + 2 * 60000 - 1000 } });
      await nativeRefresh(page, h);
      await primary(page).filter({ hasText: locale === 'zh-CN' ? '20分钟未见新动作' : 'No new activity for 20m' }).waitFor();
      assert.ok(actionTime(await primary(page).textContent(), locale, 20), 'An unchanged old action continues aging after refresh');
      assert.ok((await reply(page).textContent()).includes('25'), 'The separate reply clock also retains its source timestamp');
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
      assertReadOnly(h);
    }, record: result => results.push(result),
  }));

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) test(`${engine}/${locale}: a fresh read with reasoning alone preserves waiting and unknown action evidence`, { timeout: 30000 },
  () => runScenario({ engine, name: `${locale}: explicit missing action evidence`,
    create: () => createHarness(engine, { width: 320, locale }),
    run: async h => {
      const at = Date.now(), timing = { turnId: 'initial', status: 'inProgress', startedAt: at - 1000, durationMs: null, observedAt: at };
      h.seedThread(ids.regular, { messages: [{ id: 'unknown-clock-reply', role: 'assistant', phase: 'commentary',
        text: '这个展示时间不能代替未知动作时间', timestamp: at - 1000, turnId: 'initial' }] });
      h.setRuntime(ids.regular, 'running');
      const activity = { turnId: 'initial', lastActionAt: null, lastMessageAt: null, lastEventAt: at - 500, activeOperation: null };
      h.patchHistory(ids.regular, { turnTiming: timing, runtimeActivity: activity });
      const page = await h.open(); await openDetails(page);
      assert.equal(await primary(page).textContent(), locale === 'zh-CN' ? '等待新动作' : 'Waiting for activity');
      assert.equal(await reply(page).count(), 0);
      h.patchHistory(ids.regular, { turnTiming: { ...timing, startedAt: null, observedAt: at + 2000 },
        runtimeActivity: { ...activity, lastEventAt: at + 1500 } });
      await nativeRefresh(page, h);
      await primary(page).filter({ hasText: locale === 'zh-CN' ? '暂无动作时间记录' : 'Activity time unknown' }).waitFor();
      assert.equal(await reply(page).count(), 0, 'A display-only message timestamp cannot fabricate a native action/reply clock');
      for (const theme of ['light', 'dark']) { await page.emulateMedia({ colorScheme: theme }); await detailsGeometry(page); }
      assertReadOnly(h);
    }, record: result => results.push(result),
  }));

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) for (const replyTimestamp of ['same', 'near', 'missing', 'future'])
  test(`${engine}/${locale}: ${replyTimestamp} reply timing does not manufacture a secondary age`, { timeout: 30000 },
    () => runScenario({ engine, name: `${locale}: ${replyTimestamp} secondary reply clock`,
      create: () => createHarness(engine, { width: 320, locale }),
      run: async h => {
        const at = Date.now(), lastMessageAt = replyTimestamp === 'same' ? at - 18 * 60000 : replyTimestamp === 'near' ? at - 18 * 60000 - 30000
          : replyTimestamp === 'future' ? at + 60000 : null;
        h.seedThread(ids.regular, { messages: [{ id: 'timing-guard-reply', role: 'assistant', phase: 'commentary',
          text: '没有可用的独立回复时间', timestamp: at - 23 * 60000, turnId: 'initial' }] });
        h.setRuntime(ids.regular, 'running');
        h.patchHistory(ids.regular, {
          turnTiming: { turnId: 'initial', status: 'inProgress', startedAt: at - 30 * 60000, durationMs: null, observedAt: at },
          runtimeActivity: { turnId: 'initial', lastActionAt: at - 18 * 60000, lastMessageAt,
            lastEventAt: at - 1000, activeOperation: null },
        });
        const page = await h.open(); await openDetails(page);
        assert.ok(actionTime(await primary(page).textContent(), locale, 18));
        assert.equal(await reply(page).count(), 0, 'Only a valid, substantially distinct source reply age belongs on the second line');
        for (const theme of ['light', 'dark']) { await page.emulateMedia({ colorScheme: theme }); await detailsGeometry(page); }
        assertReadOnly(h);
      }, record: result => results.push(result),
    }));

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) test(`${engine}/${locale}: a returned operation updates action timing without claiming business success`, { timeout: 30000 },
  () => runScenario({ engine, name: `${locale}: outstanding operation and read-only return`,
    create: () => createHarness(engine, { width: 320, locale }),
    run: async h => {
      const at = Date.now(), timing = { turnId: 'initial', status: 'inProgress', startedAt: at - 30 * 60000, durationMs: null, observedAt: at };
      h.seedThread(ids.regular, { messages: [{ id: 'pending-reply', role: 'assistant', phase: 'commentary', text: '合成的操作说明',
        timestamp: at - 14 * 60000, turnId: 'initial' }] });
      h.setRuntime(ids.regular, 'running');
      const activity = { turnId: 'initial', lastActionAt: at - 8 * 60000, lastMessageAt: at - 14 * 60000,
        lastEventAt: at - 1000, activeOperation: { kind: 'command', startedAt: at - 8 * 60000 } };
      h.patchHistory(ids.regular, { turnTiming: timing, runtimeActivity: activity });
      const page = await h.open(); await openDetails(page);
      const pending = await primary(page).textContent();
      assert.equal(pending, locale === 'zh-CN' ? '命令运行8分钟 · 未返回' : 'Command · 8m · no result');
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme }); await detailsGeometry(page);
      }
      h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: at + 2000 }, runtimeActivity: {
        ...activity, lastActionAt: at + 1000, lastEventAt: at + 1000, activeOperation: null,
      } });
      await nativeRefresh(page, h);
      await primary(page).filter({ hasText: locale === 'zh-CN' ? '刚有新动作' : 'New activity just now' }).waitFor();
      const returned = await page.locator('.conversation-activity-details').textContent();
      assert.doesNotMatch(returned, /成功|完成|success|complete|returned|未返回/i, 'A native return is a recent action, not business completion');
      assert.equal(await page.locator('.conversation-working-dots').count(), 1);
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
      assertReadOnly(h);
    }, record: result => results.push(result),
  }));
