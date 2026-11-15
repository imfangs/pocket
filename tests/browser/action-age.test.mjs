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
  ? text === `开始搜索资料 · ${minutes}分钟前`
  : text === `Started: Search sources · ${minutes}m ago`;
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
    const times = [...node.querySelectorAll('.conversation-activity-time')].map(element => ({
      ...box(element), overflow: element.scrollWidth > element.clientWidth,
    }));
    return { parent, dots, text, details, check, hit, lines, times, overflow: node.scrollWidth > node.clientWidth,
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
  assert.ok(value.times.every(time => !time.overflow && time.width > 0 && time.left >= value.text.left - 1 && time.right <= value.text.right + 1),
    'The action time stays fully visible even when a long description is shortened: ' + JSON.stringify(value));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'The page remains within the narrow viewport');
  return value;
};
const nativeRefresh = async (page, h) => {
  const before = h.count('history');
  const response = page.waitForResponse(response => /\/history(?:\?|$)/.test(new URL(response.url()).pathname) && response.status() === 200);
  await refresh(page); await response;
  assert.ok(h.count('history') > before, 'The existing native GET supplies the new sample');
};

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) test(`${engine}/${locale}: reasoning and read timestamps do not reset the latest action description and time`, { timeout: 30000 },
  () => runScenario({ engine, name: `${locale}: stable action description and occurrence time`,
    create: () => createHarness(engine, { width: 320, locale }),
    run: async h => {
      const at = Date.now(), timing = { turnId: 'initial', status: 'inProgress', startedAt: at - 30 * 60000, durationMs: null, observedAt: at };
      h.seedThread(ids.regular, { messages: [{ id: 'old-reply', role: 'assistant', phase: 'commentary', text: '合成的已知回复',
        timestamp: at - 23 * 60000, turnId: 'initial' }] });
      h.setRuntime(ids.regular, 'running');
      const activity = { turnId: 'initial', lastActionAt: at - 18 * 60000, lastMessageAt: at - 23 * 60000,
        lastEventAt: at - 4000, activeOperation: null,
        latestAction: { kind: 'tool', state: 'started', at: at - 18 * 60000, label: 'search' } };
      h.patchHistory(ids.regular, { turnTiming: timing, runtimeActivity: activity });
      const page = await h.open(); await openDetails(page);
      assert.equal(await primary(page).count(), 1, 'One information line identifies the latest action and its occurrence time');
      const first = await primary(page).textContent();
      assert.ok(actionTime(first, locale, 18), first);
      assert.equal(await reply(page).count(), 0, 'The older reply does not add a second clock');
      h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: at + 60000 },
        runtimeActivity: { ...activity, lastEventAt: at + 60000 - 1000 } });
      await nativeRefresh(page, h);
      await primary(page).filter({ hasText: locale === 'zh-CN' ? '开始搜索资料 · 19分钟前' : 'Started: Search sources · 19m ago' }).waitFor();
      assert.ok(actionTime(await primary(page).textContent(), locale, 19), 'A new read or reasoning event ages the same action without changing its description');
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        await detailsGeometry(page);
      }
      h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: at + 2 * 60000 },
        runtimeActivity: { ...activity, lastEventAt: at + 2 * 60000 - 1000 } });
      await nativeRefresh(page, h);
      await primary(page).filter({ hasText: locale === 'zh-CN' ? '开始搜索资料 · 20分钟前' : 'Started: Search sources · 20m ago' }).waitFor();
      assert.ok(actionTime(await primary(page).textContent(), locale, 20), 'The selected action keeps its own occurrence time after refresh');
      assert.equal(await reply(page).count(), 0, 'Refreshing does not expose a second reply clock');
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
      assertReadOnly(h);
    }, record: result => results.push(result),
  }));

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) test(`${engine}/${locale}: raw command, token and path labels cannot enter the safe action caption`, { timeout: 30000 },
  () => runScenario({ engine, name: `${locale}: fixed action categories exclude raw command data`,
    create: () => createHarness(engine, { width: 320, locale }),
    run: async h => {
      const at = Date.now();
      const timing = { turnId: 'initial', status: 'inProgress', startedAt: at - 50 * 60000, durationMs: null, observedAt: at };
      h.seedThread(ids.regular, { messages: [{ id: 'safe-category-reply', role: 'assistant', phase: 'commentary',
        text: '合成的可见说明', timestamp: at - 7 * 60000, turnId: 'initial' }] });
      h.setRuntime(ids.regular, 'running');
      const rawLabels = ['printf fixture-private-command', 'fixture-private-token', '/fixture/private/path.txt'];
      const action = { kind: 'command', state: 'started', at: at - 2 * 60000, label: 'command',
        command: rawLabels[0], token: rawLabels[1], path: rawLabels[2], summary: rawLabels.join(' ') };
      const activity = { turnId: 'initial', lastActionAt: action.at, lastMessageAt: at - 7 * 60000,
        lastEventAt: at - 1000, activeOperation: null, latestAction: action };
      h.patchHistory(ids.regular, { turnTiming: timing, runtimeActivity: activity });
      const page = await h.open(); await openDetails(page);
      const known = locale === 'zh-CN' ? '开始执行命令 · 2分钟前' : 'Started: Run a command · 2m ago';
      const fallback = locale === 'zh-CN' ? '等待新的进展' : 'Waiting for new progress';
      const assertSafe = async () => {
        const caption = await page.locator('.conversation-activity-summary').textContent();
        const title = await page.locator('.conversation-activity-description').getAttribute('title');
        for (const raw of rawLabels) {
          assert.ok(!caption.includes(raw), 'Raw command data cannot enter the caption');
          assert.ok(!title.includes(raw), 'Raw command data cannot enter its tooltip');
        }
        assert.equal(await reply(page).count(), 0);
      };
      assert.equal(await primary(page).textContent(), known);
      await assertSafe();
      let sample = at;
      for (const label of rawLabels) {
        sample += 2000;
        h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: sample }, runtimeActivity: activity });
        await nativeRefresh(page, h);
        await primary(page).filter({ hasText: known }).waitFor();
        sample += 2000;
        h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: sample },
          runtimeActivity: { ...activity, latestAction: { ...action, label } } });
        await nativeRefresh(page, h);
        await primary(page).filter({ hasText: fallback }).waitFor();
        assert.equal(await page.locator('.conversation-activity-time').count(), 0, 'A rejected label cannot keep an invented action time');
        await assertSafe();
      }
      for (const theme of ['light', 'dark']) { await page.emulateMedia({ colorScheme: theme }); await detailsGeometry(page); }
      assertReadOnly(h);
    }, record: result => results.push(result),
  }));

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) test(`${engine}/${locale}: only the exact current-turn message can provide a visible action excerpt`, { timeout: 30000 },
  () => runScenario({ engine, name: `${locale}: message descriptor identity and live text update`,
    create: () => createHarness(engine, { width: 320, locale }),
    run: async h => {
      const at = Date.now();
      const timing = { turnId: 'initial', status: 'inProgress', startedAt: at - 20 * 60000, durationMs: null, observedAt: at };
      const body = 'Synthetic visible update with a known detail. ' + 'Keep the original user-facing text visible. '.repeat(5);
      const message = { id: 'exact-message', role: 'assistant', phase: 'commentary', text: body,
        timestamp: at - 2 * 60000, turnId: 'initial' };
      const foreign = { ...message, id: 'foreign-message', turnId: 'another-turn', text: 'A different turn must not supply this excerpt.' };
      h.seedThread(ids.regular, { messages: [message] }); h.setRuntime(ids.regular, 'running');
      const action = { kind: 'message', state: 'updated', at: at - 2 * 60000, label: 'message', messageId: 'missing-message' };
      const activity = { turnId: 'initial', lastActionAt: action.at, lastMessageAt: action.at,
        lastEventAt: at - 1000, activeOperation: null, latestAction: action };
      h.patchHistory(ids.regular, { turnTiming: timing, runtimeActivity: activity });
      const page = await h.open(); await openDetails(page);
      const generic = locale === 'zh-CN' ? '更新回复有更新 · 2分钟前' : 'Update: Update the reply · 2m ago';
      assert.equal(await primary(page).textContent(), generic, 'A wrong message ID cannot borrow the visible reply body');
      const match = async (messageId, sample) => {
        h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: at + sample },
          runtimeActivity: { ...activity, latestAction: { ...action, messageId } } });
        await nativeRefresh(page, h);
      };
      await match(message.id, 2000);
      const description = page.locator('.conversation-activity-description');
      await description.filter({ hasText: 'Synthetic visible update with a known detail.' }).waitFor();
      const excerpt = await description.textContent();
      assert.ok(excerpt.length <= 100 && excerpt.startsWith('Synthetic visible update with a known detail.'),
        'The exact source reply provides a bounded plain-text excerpt');
      assert.equal(await description.getAttribute('title'), excerpt);
      assert.equal((await page.locator('.conversation-activity-time').textContent()).trim(), locale === 'zh-CN' ? '· 2分钟前' : '· 2m ago');
      for (const theme of ['light', 'dark']) { await page.emulateMedia({ colorScheme: theme }); await detailsGeometry(page); }
      h.seedThread(ids.regular, { messages: [foreign, message] });
      await match(foreign.id, 4000);
      await primary(page).filter({ hasText: generic }).waitFor();
      assert.ok(!(await primary(page).textContent()).includes(foreign.text), 'A message from another turn cannot supply the description');
      await match(message.id, 6000);
      await description.filter({ hasText: 'Synthetic visible update with a known detail.' }).waitFor();
      const streamed = { ...message, text: 'Synthetic streamed reply just arrived.' };
      h.seedThread(ids.regular, { messages: [foreign, streamed] });
      await match(message.id, 8000);
      await description.filter({ hasText: streamed.text }).waitFor();
      assert.equal((await page.locator('.conversation-activity-time').textContent()).trim(), locale === 'zh-CN' ? '· 刚刚' : '· Just now',
        'A genuine same-message text update uses its local observation time');
      assert.equal(await reply(page).count(), 0);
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
      assert.equal(await primary(page).textContent(), locale === 'zh-CN' ? '等待新的进展' : 'Waiting for new progress');
      assert.equal(await page.locator('.conversation-activity-time').count(), 0, 'No action descriptor means no invented occurrence time');
      assert.equal(await reply(page).count(), 0);
      await detailsGeometry(page);
      h.patchHistory(ids.regular, { turnTiming: { ...timing, startedAt: null, observedAt: at + 2000 },
        runtimeActivity: { ...activity, lastEventAt: at + 1500 } });
      await nativeRefresh(page, h);
      await primary(page).filter({ hasText: locale === 'zh-CN' ? '等待新的进展' : 'Waiting for new progress' }).waitFor();
      assert.equal(await page.locator('.conversation-activity-time').count(), 0);
      assert.equal(await reply(page).count(), 0, 'A display-only message timestamp cannot fabricate a native action/reply clock');
      for (const theme of ['light', 'dark']) { await page.emulateMedia({ colorScheme: theme }); await detailsGeometry(page); }
      assertReadOnly(h);
    }, record: result => results.push(result),
  }));

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) for (const replyTimestamp of ['same', 'near', 'missing', 'future'])
  test(`${engine}/${locale}: ${replyTimestamp} reply timing does not manufacture another action or clock`, { timeout: 30000 },
    () => runScenario({ engine, name: `${locale}: ${replyTimestamp} reply cannot replace the latest descriptor`,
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
            lastEventAt: at - 1000, activeOperation: null,
            latestAction: { kind: 'tool', state: 'started', at: at - 18 * 60000, label: 'search' } },
        });
        const page = await h.open(); await openDetails(page);
        assert.ok(actionTime(await primary(page).textContent(), locale, 18));
        assert.equal(await reply(page).count(), 0, 'Reply timing cannot add another description or clock');
        for (const theme of ['light', 'dark']) { await page.emulateMedia({ colorScheme: theme }); await detailsGeometry(page); }
        assertReadOnly(h);
      }, record: result => results.push(result),
    }));

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) test(`${engine}/${locale}: a returned operation updates timing without claiming business success`, { timeout: 30000 },
  () => runScenario({ engine, name: `${locale}: outstanding operation and read-only return`,
    create: () => createHarness(engine, { width: 320, locale }),
    run: async h => {
      const at = Date.now(), timing = { turnId: 'initial', status: 'inProgress', startedAt: at - 30 * 60000, durationMs: null, observedAt: at };
      h.seedThread(ids.regular, { messages: [{ id: 'pending-reply', role: 'assistant', phase: 'commentary', text: '合成的操作说明',
        timestamp: at - 14 * 60000, turnId: 'initial' }] });
      h.setRuntime(ids.regular, 'running');
      const activity = { turnId: 'initial', lastActionAt: at - 8 * 60000, lastMessageAt: at - 14 * 60000,
        lastEventAt: at - 1000, activeOperation: { kind: 'file', startedAt: at - 8 * 60000 },
        latestAction: { kind: 'file', state: 'started', at: at - 8 * 60000, label: 'file' } };
      h.patchHistory(ids.regular, { turnTiming: timing, runtimeActivity: activity });
      const page = await h.open(); await openDetails(page);
      const pending = await primary(page).textContent();
      assert.equal(pending, locale === 'zh-CN' ? '开始修改文件 · 8分钟前' : 'Started: Modify files · 8m ago');
      assert.equal(await reply(page).count(), 0, 'Only the latest specific action is disclosed');
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme }); await detailsGeometry(page);
      }
      h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: at + 2000 }, runtimeActivity: {
        ...activity, lastActionAt: at + 1000, lastEventAt: at + 1000, activeOperation: null,
        latestAction: { kind: 'file', state: 'completed', at: at + 1000, label: 'file' },
      } });
      await nativeRefresh(page, h);
      await primary(page).filter({ hasText: locale === 'zh-CN' ? '修改文件已结束 · 刚刚' : 'Returned: Modify files · Just now' }).waitFor();
      const returned = await page.locator('.conversation-activity-details').textContent();
      assert.doesNotMatch(returned, /成功|任务完成|会话完成|business success|turn complete|whole task/i,
        'The specific file call ended without claiming the model turn or business goal completed');
      assert.equal(await reply(page).count(), 0);
      await detailsGeometry(page);
      assert.equal(await page.locator('.conversation-working-dots').count(), 1);
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
      assertReadOnly(h);
    }, record: result => results.push(result),
  }));
