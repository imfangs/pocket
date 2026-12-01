import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHarness, engines, ids, refresh } from './fixture.mjs';
import { runScenario } from './scenario.mjs';

const results = [];
after(() => {
  const path = resolve(process.env.POCKET_RUNTIME_REPORT || '.local/qa/browser-runtime/scenarios.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ scenarios: results }, null, 2) + '\n');
});

const toggle = page => page.locator('.conversation-activity-toggle');
const summary = page => page.locator('.conversation-activity-summary');
const primary = page => page.locator('.conversation-activity-primary');
const reply = page => page.locator('.conversation-activity-reply');
const readonlyCalls = h => h.calls.filter(call => call.action === 'history' || call.action === 'transcript').length;
const nativeRefresh = async page => {
  const response = page.waitForResponse(response => /\/history(?:\?|$)/.test(new URL(response.url()).pathname) && response.status() === 200);
  await refresh(page); await response;
};
const belowDotsGeometry = async page => {
  const value = await toggle(page).evaluate(button => {
    const node = button.closest('.conversation-working,.conversation-activity-unconfirmed');
    const box = target => { const r = target.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom,
      width: r.width, height: r.height, centerX: (r.left + r.right) / 2, centerY: (r.top + r.bottom) / 2 }; };
    const parent = box(node), dots = box(node.querySelector('.conversation-working-dots')), hit = box(button),
      details = box(node.querySelector('.conversation-activity-details')), text = box(node.querySelector('.conversation-activity-summary')),
      check = box(node.querySelector('.conversation-activity-check'));
    const lines = [...node.querySelectorAll('.conversation-activity-primary,.conversation-activity-reply')].map(element => ({
      ...box(element), overflow: element.scrollWidth > element.clientWidth,
    }));
    const times = [...node.querySelectorAll('.conversation-activity-time')].map(element => ({
      ...box(element), overflow: element.scrollWidth > element.clientWidth,
    }));
    return { parent, dots, hit, details, text, check, lines, times, overflow: node.scrollWidth > node.clientWidth,
      overlap: hit.left < check.right && hit.right > check.left && hit.top < check.bottom && hit.bottom > check.top };
  });
  assert.equal(value.parent.height, 64, JSON.stringify(value));
  assert.ok(value.text.top >= value.dots.bottom + 4, 'Details belong below the visible dots: ' + JSON.stringify(value));
  assert.ok(value.details.top >= value.dots.bottom + 4, JSON.stringify(value));
  assert.ok(Math.abs(value.text.centerY - value.check.centerY) <= 1, 'Text and refresh share the lower row: ' + JSON.stringify(value));
  assert.ok(Math.abs(value.details.centerX - value.parent.centerX) <= 1, 'The lower row remains centred: ' + JSON.stringify(value));
  assert.deepEqual([value.hit.width, value.hit.height], [44, 44]);
  assert.ok(value.check.width >= 44 && value.check.height >= 44, JSON.stringify(value));
  assert.equal(value.overlap, false, 'Interactive rectangles must not intersect: ' + JSON.stringify(value));
  assert.equal(value.overflow, false, JSON.stringify(value));
  assert.ok(value.text.height <= 40 && value.details.height <= 44, 'The compact summary fits at most two lines: ' + JSON.stringify(value));
  assert.ok(value.lines.every(line => !line.overflow && line.left >= value.parent.left - 1 && line.right <= value.parent.right + 1),
    'Each visible line fits within the disclosure: ' + JSON.stringify(value));
  assert.ok(value.times.every(time => !time.overflow && time.width > 0 && time.left >= value.text.left - 1 && time.right <= value.text.right + 1),
    'The occurrence time remains fully visible: ' + JSON.stringify(value));
  return value;
};
const openDetails = async page => {
  await toggle(page).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false');
  assert.equal(await summary(page).count(), 0);
  assert.equal(await toggle(page).evaluate(node => node.parentElement.getBoundingClientRect().height), 20);
  const hit = await toggle(page).evaluate(node => { const rect = node.getBoundingClientRect(); return [rect.width, rect.height]; });
  assert.deepEqual(hit, [44, 44]);
  await toggle(page).click();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
  await summary(page).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-controls'), await page.locator('.conversation-activity-details').getAttribute('id'));
  await belowDotsGeometry(page);
};

for (const engine of engines) test(`${engine}: a long text silence exposes the latest specific action and keeps rechecking read-only`, { timeout: 30000 },
  () => runScenario({ engine, name: 'latest native action remains observable',
    create: () => createHarness(engine),
    run: async h => {
      const at = Date.now();
      h.seedThread(ids.regular, { messages: [
        { id: 'runtime-question', role: 'user', text: '合成的运行问题', turnId: 'initial', timestamp: at - 20 * 60000 },
        { id: 'runtime-progress', role: 'assistant', phase: 'commentary', text: '合成的最近进展', turnId: 'initial', timestamp: at - 14 * 60000 },
      ] });
      h.setRuntime(ids.regular, 'running');
      h.patchHistory(ids.regular, {
        turnTiming: { turnId: 'initial', status: 'inProgress', startedAt: at - 20 * 60000, durationMs: null, observedAt: at },
        runtimeActivity: { turnId: 'initial', lastActionAt: at - 8 * 60000, lastMessageAt: at - 14 * 60000, lastEventAt: at - 8 * 60000,
          activeOperation: { kind: 'command', startedAt: at - 8 * 60000 },
          latestAction: { kind: 'command', state: 'started', at: at - 8 * 60000, label: 'build' } },
      });
      const page = await h.open();
      await page.locator('.conversation-working-dots').waitFor();
      assert.equal(await summary(page).count(), 0, 'Even long native work leaves details hidden until requested');
      const beforeToggle = readonlyCalls(h);
      await openDetails(page);
      await toggle(page).click(); assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false');
      assert.equal(await summary(page).count(), 0);
      await openDetails(page);
      assert.equal(readonlyCalls(h), beforeToggle, 'Toggling is a local disclosure, not a status request');
      await primary(page).filter({ hasText: '开始构建应用 · 8分钟前' }).waitFor();
      assert.equal(await reply(page).count(), 0, 'The latest specific action has one occurrence time');
      const input = page.locator('.conversation-composer textarea');
      await input.focus(); await input.fill('Keep this draft.');
      await input.evaluate(node => { window.runtimeInput = node; node.setSelectionRange(2, 9);
        window.runtimeCompositionEnds = 0;
        node.addEventListener('compositionend', () => window.runtimeCompositionEnds++);
        node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '中' })); });
      const control = page.getByRole('button', { name: '核对进展', exact: true });
      assert.equal((await control.textContent()).trim(), '', 'The refresh action is icon-only');
      const icon = await control.locator('svg').getAttribute('class');
      const gate = h.pause('history');
      await control.click();
      await control.locator('.conversation-activity-spinner').waitFor();
      assert.equal(await control.getAttribute('aria-busy'), 'true');
      assert.equal(await control.isDisabled(), true);
      assert.ok((await control.locator('svg').getAttribute('class')).includes('lucide-refresh-cw'));
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true', 'Refreshing never collapses the disclosure');
      assert.equal((await control.textContent()).trim(), '');
      gate.release();
      await control.locator('.conversation-activity-spinner').waitFor({ state: 'detached' });
      assert.equal(await control.isDisabled(), false);
      assert.ok(icon.includes('lucide-refresh-cw'));
      assert.equal(await input.inputValue(), 'Keep this draft.');
      assert.equal(await page.evaluate(() => window.runtimeInput === document.querySelector('.conversation-composer textarea')), true);
      assert.equal(await page.evaluate(() => window.runtimeInput === document.activeElement), true);
      assert.deepEqual(await input.evaluate(node => [node.selectionStart, node.selectionEnd]), [2, 9]);
      assert.equal(await page.evaluate(() => window.runtimeCompositionEnds), 0, 'Refreshing does not finish the user IME session');
      await input.evaluate(node => node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' })));
      assert.equal(await page.evaluate(() => window.runtimeCompositionEnds), 1);
      assert.equal(await primary(page).textContent(), '开始构建应用 · 8分钟前', 'Rechecking cannot replace the action or reset its occurrence time');
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
      assert.equal(h.calls.filter(call => call.method !== 'GET' && call.path !== '/api/sync').length, 0);
    }, record: result => results.push(result),
  }));

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) test(`${engine}/${locale}: an outstanding command cannot replace a fresher file action`, { timeout: 30000 },
  () => runScenario({ engine, name: `${locale}: recent file action beneath quiet text`,
    create: () => createHarness(engine, { width: 320, locale }),
    run: async h => {
      const at = Date.now();
      h.seedThread(ids.regular, { messages: [
        { id: 'event-question', role: 'user', text: '合成的运行问题', turnId: 'initial', timestamp: at - 20 * 60000 },
        { id: 'event-progress', role: 'assistant', phase: 'commentary', text: '合成的最近进展', turnId: 'initial', timestamp: at - 14 * 60000 },
      ] });
      h.setRuntime(ids.regular, 'running');
      h.patchHistory(ids.regular, {
        turnTiming: { turnId: 'initial', status: 'inProgress', startedAt: at - 20 * 60000, durationMs: null, observedAt: at },
        runtimeActivity: { turnId: 'initial', lastActionAt: at - 4000, lastMessageAt: at - 14 * 60000, lastEventAt: at - 4000, activeOperation: null,
          latestAction: { kind: 'file', state: 'completed', at: at - 4000, label: 'file' } },
      });
      const page = await h.open();
      await openDetails(page);
      const text = await primary(page).textContent();
      assert.equal(text, locale === 'zh-CN' ? '修改文件已结束 · 刚刚' : 'Returned: Modify files · Just now');
      assert.ok(!text.includes('最近活动：') && !/activity:/i.test(text), 'The caption identifies the concrete action');
      assert.ok(!text.includes('14分钟'), 'Real recent tool activity is distinct from the last prose message');
      assert.equal(await reply(page).count(), 0, 'Older replies cannot add another clock');
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        const geometry = await page.locator('.conversation-working').evaluate(node => {
          const parent = node.getBoundingClientRect(), children = [...node.children].filter(child => !child.classList.contains('sr-only'));
          return { height: parent.height, width: parent.width, overflow: node.scrollWidth > node.clientWidth,
            contained: children.every(child => { const rect = child.getBoundingClientRect(); return rect.left >= parent.left - 1 && rect.right <= parent.right + 1; }),
            control: node.querySelector('button').getBoundingClientRect().height };
        });
        assert.equal(geometry.height, 64, JSON.stringify(geometry));
        assert.equal(geometry.control, 44);
        assert.equal(geometry.overflow, false, JSON.stringify(geometry));
        assert.equal(geometry.contained, true, JSON.stringify(geometry));
        await belowDotsGeometry(page);
      }
      h.patchHistory(ids.regular, {
        turnTiming: { turnId: 'initial', status: 'inProgress', startedAt: at - 20 * 60000, durationMs: null, observedAt: at + 2000 },
        runtimeActivity: { turnId: 'initial', lastActionAt: at - 4000, lastMessageAt: at - 14 * 60000, lastEventAt: at - 4000,
          activeOperation: { kind: 'command', startedAt: at - 8 * 60000 },
          latestAction: { kind: 'file', state: 'completed', at: at - 4000, label: 'file' } },
      });
      await nativeRefresh(page);
      assert.equal(await primary(page).textContent(), text, 'An older outstanding tool cannot displace the selected action');
      assert.equal(await reply(page).count(), 0, 'The old command cannot add an auxiliary duration');
      const commandGeometry = await page.locator('.conversation-working').evaluate(node => ({ height: node.getBoundingClientRect().height,
        overflow: node.scrollWidth > node.clientWidth }));
      assert.equal(commandGeometry.height, 64, JSON.stringify(commandGeometry));
      assert.equal(commandGeometry.overflow, false);
      await belowDotsGeometry(page);
      await toggle(page).click();
      assert.equal(await summary(page).count(), 0);
      assert.equal(await toggle(page).evaluate(node => node.parentElement.getBoundingClientRect().height), 20);
      await openDetails(page);
      assert.equal(h.calls.filter(call => call.method !== 'GET' && call.path !== '/api/sync').length, 0);
    }, record: result => results.push(result),
  }));

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) test(`${engine}/${locale}: a 45-minute outstanding command cannot replace a two-minute build action`, { timeout: 30000 },
  () => runScenario({ engine, name: `${locale}: latest build replaces background tool duration`,
    create: () => createHarness(engine, { width: 320, locale }),
    run: async h => {
      const at = Date.now();
      const timing = { turnId: 'initial', status: 'inProgress', startedAt: at - 50 * 60000, durationMs: null, observedAt: at };
      h.seedThread(ids.regular, { messages: [
        { id: 'background-question', role: 'user', text: '合成的后台操作问题', turnId: 'initial', timestamp: at - 50 * 60000 },
        { id: 'background-progress', role: 'assistant', phase: 'commentary', text: '七分钟前的合成可见回复',
          turnId: 'initial', timestamp: at - 7 * 60000 },
      ] });
      h.setRuntime(ids.regular, 'running');
      const activity = { turnId: 'initial', lastActionAt: at - 2 * 60000, lastMessageAt: at - 7 * 60000,
        lastEventAt: at - 1000, activeOperation: { kind: 'command', startedAt: at - 45 * 60000 },
        latestAction: { kind: 'command', state: 'started', at: at - 2 * 60000, label: 'build' } };
      h.patchHistory(ids.regular, { turnTiming: timing, runtimeActivity: activity });
      const page = await h.open();
      await openDetails(page);
      const update = locale === 'zh-CN' ? '开始构建应用 · 2分钟前' : 'Started: Build the app · 2m ago';
      assert.equal(await primary(page).textContent(), update, 'The selected descriptor owns its own occurrence time');
      assert.equal(await reply(page).count(), 0, 'The compact display has one action and one time');
      assert.doesNotMatch(await summary(page).textContent(), /45|7分钟|7m|未见新动作|No new activity|未确认完成|unconfirmed/i,
        'The background tool and older reply cannot add another clock');
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        await belowDotsGeometry(page);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          'The action description and occurrence time fit the narrow viewport');
      }
      h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: at + 2000 },
        runtimeActivity: { ...activity, lastEventAt: at + 1000 } });
      const before = readonlyCalls(h);
      await nativeRefresh(page);
      assert.ok(readonlyCalls(h) > before, 'The existing read supplies the new sample');
      assert.equal(await primary(page).textContent(), update, 'A read and reasoning event do not change the selected action or time');
      assert.equal(await reply(page).count(), 0);
      assert.equal(await page.locator('.conversation-working-dots').count(), 1);
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
      assert.equal(h.calls.filter(call => call.method !== 'GET' && call.path !== '/api/sync').length, 0);
    }, record: result => results.push(result),
  }));

for (const engine of engines) test(`${engine}: a frozen short sample stops dots before the caption and later shows neutral uncertainty without moving reading or input`, { timeout: 30000 },
  () => runScenario({ engine, name: 'frozen observation and protected reading',
    create: () => createHarness(engine, { width: 320, locale: 'en-US' }),
    run: async h => {
      const at = Date.now();
      const old = Array.from({ length: 22 }, (_, index) => ({ id: `reading-${index}`, role: index % 2 ? 'assistant' : 'user',
        phase: index % 2 ? 'final' : undefined, text: `合成历史 ${index}。这是用于保留阅读位置的长文本。`.repeat(4), timestamp: at - 300000 + index, turnId: `before-${index}` }));
      h.seedThread(ids.regular, { messages: [...old, { id: 'recent-body', role: 'assistant', phase: 'commentary',
        text: '最新合成进展', timestamp: at, turnId: 'initial' }] });
      h.setRuntime(ids.regular, 'running');
      h.patchHistory(ids.regular, {
        turnTiming: { turnId: 'initial', status: 'inProgress', startedAt: at, durationMs: null, observedAt: at },
        runtimeActivity: { turnId: 'initial', lastActionAt: at, lastMessageAt: at, lastEventAt: at, activeOperation: null,
          latestAction: { kind: 'tool', state: 'started', at, label: 'tool' } },
      });
      const page = await h.open();
      await page.locator('.conversation-working-dots').waitFor();
      assert.equal(await page.locator('.conversation-activity-summary').count(), 0);
      await openDetails(page);
      assert.ok((await summary(page).textContent()).includes('Just now'), 'Short work can be explicitly inspected without waiting two minutes');
      await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
      const reduced = await page.locator('.conversation-working-dot').evaluateAll(nodes => nodes.map(node => ({
        animation: getComputedStyle(node).animationName, transform: getComputedStyle(node).transform,
      })));
      assert.equal(reduced.length, 3);
      assert.ok(reduced.every(dot => dot.animation === 'none' && dot.transform === 'none'));
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const gate = h.pause('history', { repeat: true });
      const root = page.locator('.conversation-messages');
      await root.evaluate(node => { node.scrollTop = 300; });
      const input = page.locator('.conversation-composer textarea');
      await input.focus(); await input.fill('A selected draft stays here.');
      await input.evaluate(node => { node.setSelectionRange(2, 9); window.runtimeFrozenInput = node; });
      const top = await root.evaluate(node => node.scrollTop);
      await page.evaluate(() => {
        const original = performance.now.bind(performance);
        window.runtimeMonoOffset = 65000;
        Object.defineProperty(performance, 'now', { configurable: true, value: () => original() + window.runtimeMonoOffset });
      });
      await page.locator('.conversation-activity-unconfirmed').waitFor();
      assert.equal(await page.locator('.conversation-working').count(), 0, 'Unconfirmed state cannot retain an animated current-work claim');
      assert.equal(await primary(page).textContent(), 'Unconfirmed');
      assert.equal(await reply(page).textContent(), 'Last check 1m ago', 'Expired authority remains a confirmation-age clock');
      const staticDots = await page.locator('.conversation-activity-unconfirmed .conversation-working-dot').evaluateAll(nodes => nodes.map(node => ({
        animation: getComputedStyle(node).animationName, transform: getComputedStyle(node).transform,
      })));
      assert.equal(staticDots.length, 3);
      assert.ok(staticDots.every(dot => dot.animation === 'none' && dot.transform === 'none'));
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
      await belowDotsGeometry(page);
      await page.evaluate(() => { window.runtimeMonoOffset = 130000; });
      await page.locator('.conversation-activity-unconfirmed').waitFor();
      await reply(page).filter({ hasText: 'Last check 2m ago' }).waitFor();
      assert.equal(await primary(page).textContent(), 'Unconfirmed', 'A frozen native sample cannot become a new update');
      assert.equal(await page.locator('.conversation-working-dots').count(), 1, 'Unknown keeps its disclosure control, with static dots');
      assert.equal(await page.locator('.conversation-activity-unconfirmed').evaluate(node => node.scrollWidth > node.clientWidth), false);
      await belowDotsGeometry(page);
      assert.ok(Math.abs(await root.evaluate(node => node.scrollTop) - top) <= 1);
      assert.equal(await input.inputValue(), 'A selected draft stays here.');
      assert.equal(await page.evaluate(() => window.runtimeFrozenInput === document.activeElement), true);
      assert.deepEqual(await input.evaluate(node => [node.selectionStart, node.selectionEnd]), [2, 9]);
      assert.equal(h.calls.filter(call => call.method !== 'GET' && call.path !== '/api/sync').length, 0);
      gate.release();
    }, record: result => results.push(result),
  }));

for (const engine of engines) test(`${engine}: a genuine legacy commentary append renews visible progress without replaying a request`, { timeout: 30000 },
  () => runScenario({ engine, name: 'legacy complete message append has fresh visible progress',
    create: () => createHarness(engine),
    run: async h => {
      const at = Date.now();
      const first = { id: 'legacy-first', role: 'assistant', phase: 'commentary', text: '旧时间戳的合成进展',
        turnId: 'initial', timestamp: at - 20 * 60000 };
      const timing = { turnId: 'initial', status: 'inProgress', startedAt: at - 20 * 60000, durationMs: null, observedAt: at };
      h.seedThread(ids.regular, { messages: [first] }); h.setRuntime(ids.regular, 'running');
      h.patchHistory(ids.regular, { turnTiming: timing });
      const page = await h.open();
      await openDetails(page);
      const second = { ...first, id: 'legacy-second', text: '刚刚追加的新合成进展' };
      h.seedThread(ids.regular, { messages: [first, second] });
      h.patchHistory(ids.regular, { turnTiming: { ...timing, observedAt: at + 2000 } });
      await refresh(page);
      await page.locator(`[data-message-id="${second.id}"]`).getByText(second.text, { exact: true }).waitFor();
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true', 'New same-turn visible progress does not close a manual disclosure');
      await primary(page).filter({ hasText: second.text + ' · 刚刚' }).waitFor();
      assert.equal(await reply(page).count(), 0);
      await page.locator('.conversation-working-dots').waitFor();
      assert.equal(h.calls.filter(call => call.method !== 'GET' && call.path !== '/api/sync').length, 0);
    }, record: result => results.push(result),
  }));

for (const engine of engines) test(`${engine}: short running work has a keyboard disclosure without an extra read`, { timeout: 30000 },
  () => runScenario({ engine, name: 'keyboard short-work disclosure',
    create: () => createHarness(engine),
    run: async h => {
      const at = Date.now();
      h.seedThread(ids.regular, { messages: [{ id: 'keyboard-progress', role: 'assistant', phase: 'commentary',
        text: '可由键盘检查的合成进展', timestamp: at, turnId: 'initial' }] });
      h.setRuntime(ids.regular, 'running');
      h.patchHistory(ids.regular, {
        turnTiming: { turnId: 'initial', status: 'inProgress', startedAt: at, durationMs: null, observedAt: at },
        runtimeActivity: { turnId: 'initial', lastActionAt: at, lastMessageAt: at, lastEventAt: at,
          activeOperation: { kind: 'tool', startedAt: at },
          latestAction: { kind: 'tool', state: 'started', at, label: 'tool' } },
      });
      const page = await h.open();
      await toggle(page).waitFor();
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false');
      assert.equal(await summary(page).count(), 0);
      const before = readonlyCalls(h);
      await toggle(page).focus(); await toggle(page).press('Enter');
      await primary(page).filter({ hasText: '开始调用工具 · 刚刚' }).waitFor();
      assert.equal(await reply(page).count(), 0, 'The specific tool action has one occurrence time');
      await belowDotsGeometry(page);
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
      assert.equal(await toggle(page).getAttribute('aria-label'), '收起运行详情');
      assert.equal(await toggle(page).evaluate(node => node === document.activeElement), true);
      await toggle(page).press('Enter');
      assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false');
      assert.equal(await toggle(page).getAttribute('aria-label'), '展开运行详情');
      assert.equal(await summary(page).count(), 0);
      assert.equal(readonlyCalls(h), before);
      assert.equal(h.calls.filter(call => call.method !== 'GET' && call.path !== '/api/sync').length, 0);
    }, record: result => results.push(result),
  }));

for (const engine of engines) {
  test(`${engine}: recorded turn activity and its end are visible without implying live control`, { timeout: 45000 }, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    const at = Date.now() - 6000, turnId = 'e1111111-1111-4111-8111-111111111111';
    const unavailable = { source: 'rollout', runtime: 'unavailable', canSend: false, canStop: false, activeTurnId: null };
    function stored(status, when, action) {
      const recordedTurn = { turnId, status, at: when, ...(action ? { action } : {}) };
      h.patchHistory(ids.regular, { ...unavailable, recordedTurn });
      h.patchTranscript(ids.regular, { recordedTurn });
    }
    stored('activity', at, 'command');
    const page = await h.open(), mark = page.locator('.recorded-turn-status');
    await mark.getByText(/命令执行结束/).waitFor();
    assert.equal(await mark.locator('time').getAttribute('datetime'), new Date(at).toISOString());
    assert.equal(await page.locator('.conversation-working-dots:visible,.runtime-active:visible,.stop-execution button:visible').count(), 0);
    stored('completed', at + 2000);
    await nativeRefresh(page);
    await mark.getByText(/轮次完成/).waitFor();
    assert.equal(await mark.locator('time').getAttribute('datetime'), new Date(at + 2000).toISOString());
    h.patchHistory(ids.regular, { ...unavailable });
    h.patchTranscript(ids.regular, {});
    await nativeRefresh(page); await mark.waitFor({ state: 'detached' });
    assert.deepEqual(h.errors, []);
  });
}
