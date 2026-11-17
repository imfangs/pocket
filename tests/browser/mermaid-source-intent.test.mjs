import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHarness, engines, ids, refresh } from './fixture.mjs';
import { runScenario } from './scenario.mjs';

const results = [];
after(() => {
  const path = resolve(process.env.POCKET_DIAGRAM_INTENT_REPORT || '.local/qa/mermaid-transient-2026-11-17/browser.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ scenarios: results }, null, 2) + '\n');
});
const source = 'flowchart TD\n  I["交流与材料"] --> T["Topic：持续的事情"]\n  T --- S["共同认识 · 决定 · 成果 · 当前状态"]\n  T --> A["具体任务 A"]\n  T --> B["具体任务 B"]\n  A --> E1["执行会话 / Agent"]\n  B --> E2["执行会话 / Agent"]\n  E1 --> R["结果、证据与需要判断的问题"]\n  E2 --> R';

async function delayedDiagram(h) {
  h.patchHistory(ids.regular, { messages: [{ id: 'intent-chart', role: 'assistant', phase: 'final', turnId: 'diagram-intent', timestamp: Date.now(), text: '```mermaid\n' + source + '\n```' }] });
  // Hold only the real diagram worker's first job. Static modules, the Pele
  // parser, SVG validation, CSP and image decoding still use the compiled app.
  await h.addInitScript(() => {
    const NativeWorker = window.Worker, pending = [];
    let released = false;
    window.Worker = class extends NativeWorker {
      constructor(url, options) { super(url, options); this.diagram = String(url).includes('/mermaid.worker-'); }
      postMessage(message, ...rest) {
        if (this.diagram && !released) pending.push(() => super.postMessage(message, ...rest));
        else super.postMessage(message, ...rest);
      }
    };
    window.releaseDiagramFixture = () => { released = true; for (const send of pending.splice(0)) send(); };
    window.holdDiagramFixture = () => { released = false; };
  });
  const page = await h.open(), block = page.locator('.mermaid-block'), pre = block.locator('pre');
  await pre.waitFor();
  assert.equal(await block.getAttribute('data-diagram-state'), 'loading');
  return { h, page, block, pre, release: () => page.evaluate(() => window.releaseDiagramFixture()) };
}

for (const engine of engines) for (const locale of ['zh-CN', 'en-US']) {
  const flow = (name, run) => test(`${engine}: ${locale} 390px ${name}`, { timeout: 30000 }, () =>
    runScenario({ engine, name: `${locale} 390px ${name}`, create: () => createHarness(engine, { locale, width: 390 }),
      run: async h => run(await delayedDiagram(h)), record: result => results.push(result) }));

  flow('touch scroll during loading returns to the rendered diagram without reentering', async ({ page, block, pre, release }) => {
    await pre.evaluate(element => {
      element.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch', isPrimary: true, bubbles: true }));
      element.focus();
      element.scrollTop = 80;
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, pointerType: 'touch', isPrimary: true, bubbles: true }));
    });
    await release();
    await page.waitForFunction(() => document.querySelector('.mermaid-block')?.dataset.diagramState === 'ready');
    await block.locator('.diagram-preview').waitFor();
    assert.equal(await block.locator('pre').count(), 0, 'A loading scroll is not a durable source selection');
    assert.equal(await page.locator('.conversation-live').count(), 1);
  });

  flow('temporary source focus releases after blur when the diagram is ready', async ({ page, block, pre, release }) => {
    await pre.focus();
    await release();
    await page.waitForFunction(() => document.querySelector('.mermaid-block')?.dataset.diagramState === 'ready');
    assert.equal(await pre.evaluate(element => document.activeElement === element), true);
    assert.equal(await pre.textContent(), source);
    await block.locator('.copy-button').focus();
    await block.locator('.diagram-preview').waitFor();
  });

  flow('selected source text survives a late result and releases when cleared', async ({ page, block, pre, release }) => {
    await pre.evaluate(element => {
      element.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 8, pointerType: 'touch', bubbles: true }));
      const text = element.querySelector('code').firstChild, range = document.createRange();
      range.setStart(text, 0); range.setEnd(text, 12);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    });
    const selected = await page.evaluate(() => window.getSelection().toString());
    await release();
    await page.waitForFunction(() => document.querySelector('.mermaid-block')?.dataset.diagramState === 'ready');
    assert.equal(await page.evaluate(() => window.getSelection().toString()), selected);
    assert.equal(await pre.textContent(), source);
    await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 8, pointerType: 'touch', bubbles: true })));
    assert.equal(await page.evaluate(() => window.getSelection().toString()), selected, 'Touch cancellation must retain an established selection');
    await page.evaluate(() => window.getSelection().removeAllRanges());
    await block.locator('.diagram-preview').waitFor();
  });

  flow('pointer cancellation without a selection also returns to the ready diagram', async ({ page, block, pre, release }) => {
    await pre.evaluate(element => {
      element.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 10, pointerType: 'touch', bubbles: true }));
      element.focus();
      window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 10, pointerType: 'touch', bubbles: true }));
    });
    await release();
    await page.waitForFunction(() => document.querySelector('.mermaid-block')?.dataset.diagramState === 'ready');
    await block.locator('.diagram-preview').waitFor();
  });

  flow('explicit diagram choice works across source blur and explicit source mode stays selected', async ({ page, block, pre, release }) => {
    await pre.focus(); await release();
    await page.waitForFunction(() => document.querySelector('.mermaid-block')?.dataset.diagramState === 'ready');
    const diagram = block.locator('.diagram-graph-toggle'), sourceMode = block.locator('.diagram-source-toggle');
    await diagram.click();
    await block.locator('.diagram-preview').waitFor();
    await sourceMode.click();
    assert.equal(await block.locator('pre').textContent(), source);
    await page.locator('.conversation-composer textarea').focus();
    assert.equal(await block.locator('pre').textContent(), source, 'Explicit source choice survives focus elsewhere');
    await diagram.click();
    await block.locator('.diagram-preview').waitFor();
    for (const button of [diagram, sourceMode]) {
      const rect = await button.boundingBox(); assert.ok(rect.height >= 44 && rect.width >= 44);
    }
  });

  flow('keyboard reading protects a new fallback after a pointer-origin source node was removed', async ({ h, page, block, pre, release }) => {
    await pre.evaluate(element => {
      element.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 9, pointerType: 'touch', bubbles: true }));
      element.focus();
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9, pointerType: 'touch', bubbles: true }));
    });
    await release(); await block.locator('.diagram-preview').waitFor();
    await page.evaluate(() => window.holdDiagramFixture());
    const changed = source + '\n  R --> Next["继续阅读"]';
    const messages = [{ id: 'intent-chart', role: 'assistant', phase: 'final', turnId: 'diagram-intent', timestamp: Date.now(), text: '```mermaid\n' + changed + '\n```' }];
    h.patchHistory(ids.regular, { messages }); h.patchTranscript(ids.regular, { messages });
    await refresh(page); await pre.waitFor();
    assert.equal(await pre.textContent(), changed);
    await block.locator('.copy-button').focus(); await page.keyboard.press('Tab');
    assert.equal(await pre.evaluate(element => document.activeElement === element), true);
    await release();
    await page.waitForFunction(() => document.querySelector('.mermaid-block')?.dataset.diagramState === 'ready');
    assert.equal(await pre.evaluate(element => document.activeElement === element), true, 'A former source node cannot classify the new keyboard focus as pointer focus');
    assert.equal(await pre.textContent(), changed);
    await block.locator('.copy-button').focus(); await block.locator('.diagram-preview').waitFor();
  });
}
