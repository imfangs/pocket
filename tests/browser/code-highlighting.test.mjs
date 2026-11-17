import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHarness, engines, ids, refresh } from './fixture.mjs';
import { runScenario } from './scenario.mjs';

const results = [], evidence = [], screenshots = [];
const answerId = 'syntax-highlight-answer';
const fence = (language, source) => '```' + language + '\n' + source + '```';
function install(h, text) {
  const messages = [
    { id: 'syntax-highlight-user', role: 'user', text: 'Synthetic code review', turnId: 'initial', timestamp: Date.now() - 1000 },
    { id: answerId, role: 'assistant', phase: 'final', text, turnId: 'initial', timestamp: Date.now() },
  ];
  h.patchHistory(ids.regular, { messages }); h.patchTranscript(ids.regular, { messages });
}
function flow(engine, name, options, run) {
  test(`${engine}: ${name}`, { timeout: 30000 }, () => runScenario({ engine, name,
    create: () => createHarness(engine, options), run, record: result => results.push(result) }));
}
after(() => {
  const path = resolve(process.env.POCKET_SYNTAX_REPORT || '.local/qa/code-highlighting-2026-11-17/browser.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ passed: results.length > 0 && results.every(result => result.passed),
    scenarios: results, evidence, screenshots, externalNetworkRequests: 0 }, null, 2) + '\n');
});

for (const engine of engines) {
  flow(engine, '320px common code grammars retain source, copy and internal horizontal scrolling', { width: 320 }, async h => {
    const sources = {
      typescript: 'const message: string = "中文 ' + 'x'.repeat(160) + '";\n',
      js: 'const count = 7; // comment\n', json: '{"message":"中文", "count":2}\n',
      sh: 'printf "%s\\n" "$PATH"\n', python: 'def greet(name):\n    return "hello " + name\n',
      css: '.message { color: red; }\n', html: '<script>alert("example")</script><img src="https://example.invalid/x">\n',
      unknown: 'Literal <script> and unregistered language.\n',
    };
    install(h, Object.entries(sources).map(([language, source]) => fence(language, source)).join('\n\n'));
    await h.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.codeCopied = text; } } }); });
    const page = await h.open(), row = page.locator(`[data-message-id="${answerId}"]`);
    await page.waitForFunction(() => [...document.querySelectorAll('[data-message-id="syntax-highlight-answer"] pre')].filter(pre => pre.dataset.syntaxState === 'highlighted').length === 7);
    for (const [language, source] of Object.entries(sources)) {
      const code = row.locator(`code.language-${language}`);
      assert.equal(await code.textContent(), source);
      assert.equal(await code.locator('.syntax-token').count() > 0, language !== 'unknown');
    }
    assert.equal(await row.locator('script,img,iframe').count(), 0, 'HTML examples remain inert text');
    const pre = row.locator('pre').first();
    const layout = await pre.evaluate(element => { element.scrollLeft = 90; return { left: element.scrollLeft,
      width: element.clientWidth, contentWidth: element.scrollWidth,
      rootWidth: document.documentElement.clientWidth, rootContentWidth: document.documentElement.scrollWidth }; });
    assert.ok(layout.contentWidth > layout.width); assert.ok(layout.left > 0);
    assert.ok(layout.rootContentWidth <= layout.rootWidth + 1);
    await row.locator('.code-block').first().getByRole('button', { name: '复制代码', exact: true }).click();
    assert.equal(await page.evaluate(() => window.codeCopied), sources.typescript);
    const keyword = row.locator('.syntax-keyword').first();
    const light = await keyword.evaluate(element => getComputedStyle(element).color);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(before => getComputedStyle(document.querySelector('.syntax-keyword')).color !== before, light);
    const dark = await keyword.evaluate(element => getComputedStyle(element).color);
    if (process.env.POCKET_SYNTAX_SCREENSHOT && engine === 'chromium') {
      const path = resolve(process.env.POCKET_SYNTAX_SCREENSHOT); mkdirSync(dirname(path), { recursive: true });
      await pre.evaluate(element => { element.scrollLeft = 0; });
      await page.locator('.conversation-messages').evaluate(element => { element.scrollTop = 0; });
      await page.screenshot({ path });
      screenshots.push(path);
    }
    evidence.push({ engine, build: h.build, languages: Object.keys(sources), light, dark, layout, rawCopy: true, inertHtml: true });
  });

  flow(engine, 'late grammar and streamed growth preserve selected nodes then apply the newest source', { width: 320 }, async h => {
    install(h, 'No code yet.');
    await h.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.codeCopied = text; } } }); });
    const page = await h.open();
    let release; const held = new Promise(done => { release = done; });
    await page.route(/\/prism-typescript[^/]*\.js(?:\?.*)?$/, async route => { await held; await route.fallback(); });
    const original = 'const original: string = "' + 'x'.repeat(180) + '";\n';
    install(h, fence('typescript', original) + '\n\nInitial source.'); await refresh(page);
    const row = page.locator(`[data-message-id="${answerId}"]`), pre = row.locator('pre');
    await pre.waitFor();
    await pre.evaluate(element => {
      const code = element.querySelector('code'), range = document.createRange();
      range.setStart(code.firstChild, 0); range.setEnd(code.firstChild, 5);
      const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      window.originalCodePre = element; window.originalCodeElement = code; window.selectedCodeNode = range.startContainer;
      window.originalCodeHtml = code.innerHTML; element.scrollLeft = 90;
      element.dispatchEvent(new Event('scroll')); document.dispatchEvent(new Event('selectionchange'));
    });
    release();
    await page.waitForFunction(() => !!window.Prism?.languages?.typescript);
    assert.equal(await pre.locator('.syntax-token').count(), 0, 'The arrived grammar does not replace selected plain text');
    const latest = original + 'const next: number = 42;\n';
    install(h, fence('typescript', latest) + '\n\nNew source arrived.');
    const canonicalReads = Promise.all(['history', 'transcript'].map(action =>
      page.waitForResponse(response => response.url().endsWith('/' + action) && response.status() === 200).then(response => response.json())));
    await refresh(page);
    for (const incoming of await canonicalReads) assert.ok(incoming.messages.some(message => message.text.includes('New source arrived.')));
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const heldState = await pre.evaluate(element => ({ samePre: element === window.originalCodePre,
      sameCode: element.querySelector('code') === window.originalCodeElement,
      sameHtml: element.querySelector('code').innerHTML === window.originalCodeHtml,
      sameSelectionNode: document.getSelection().anchorNode === window.selectedCodeNode,
      selection: document.getSelection().toString(), source: element.textContent, scrollLeft: element.scrollLeft }));
    assert.equal(heldState.samePre, true); assert.equal(heldState.sameCode, true); assert.equal(heldState.sameHtml, true);
    assert.equal(heldState.sameSelectionNode, true); assert.equal(heldState.selection, 'const');
    assert.equal(heldState.source, original); assert.ok(heldState.scrollLeft > 0);
    // Pocket's existing reader also holds the entire selected message. New
    // canonical reads must not bypass it to change a selected code subtree.
    await page.evaluate(() => { document.getSelection().removeAllRanges(); document.dispatchEvent(new Event('selectionchange')); });
    await page.waitForFunction(value => {
      const pre = document.querySelector('[data-message-id="syntax-highlight-answer"] pre');
      return pre?.dataset.syntaxState === 'highlighted' && pre.textContent === value;
    }, latest);
    assert.equal(await pre.evaluate(element => element === window.originalCodePre && element.querySelector('code') === window.originalCodeElement), true);
    assert.ok(await pre.evaluate(element => element.scrollLeft) > 0);
    await row.getByText('New source arrived.', { exact: true }).waitFor();
    await row.locator('.code-block').getByRole('button', { name: '复制代码', exact: true }).click();
    assert.equal(await page.evaluate(() => window.codeCopied), latest);
    // A replacement is not streaming growth: it must not show the old source
    // or carry a far-right viewport into unrelated code.
    const replacement = 'export const replaced: number = 3;\n';
    install(h, fence('typescript', replacement)); await refresh(page);
    await page.waitForFunction(value => document.querySelector('[data-message-id="syntax-highlight-answer"] pre')?.textContent === value, replacement);
    assert.equal(await pre.evaluate(element => element.scrollLeft), 0);
    evidence.push({ engine, build: h.build, heldState, latestApplied: true, copiedNewestSource: true, replacementResetsHorizontalPosition: true });
  });

  flow(engine, 'a failed lazy grammar keeps code readable and never rejects the conversation', { width: 390 }, async h => {
    install(h, 'No code yet.'); const page = await h.open();
    await page.route(/\/prism-python[^/]*\.js(?:\?.*)?$/, route => route.abort('failed'));
    const source = 'def keep_reading():\n    return "plain source"\n';
    const failure = page.waitForEvent('requestfailed', { predicate: request => /prism-python/.test(request.url()) });
    install(h, fence('python', source)); await refresh(page); await failure;
    const pre = page.locator(`[data-message-id="${answerId}"] pre`); await pre.waitFor();
    assert.equal(await pre.textContent(), source); assert.equal(await pre.locator('.syntax-token').count(), 0);
    assert.equal(await pre.getAttribute('data-syntax-state'), 'plain');
    assert.equal(await page.locator('.code-block-header').getByText('python', { exact: true }).count(), 1);
    evidence.push({ engine, build: h.build, lazyFailure: true, originalCodeReadable: true });
  });
}
