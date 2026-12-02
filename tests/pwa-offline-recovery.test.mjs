import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';

const script = stripTypeScriptTypes(readFileSync(new URL('../src/offlineRecovery.ts', import.meta.url), 'utf8'));
const origin = 'https://pocket.test';
function entryResponse() {
  const html = '<meta name="pocket-build" content="' + '1'.repeat(64) + '"><div id="root"></div>';
  const response = new Response(html, { headers: { 'Content-Type': 'text/html' } });
  Object.defineProperty(response, 'url', { value: origin + '/' });
  return response;
}

function start(fetch, storage) {
  const window = new EventTarget(), document = new EventTarget(), timers = new Map();
  let elapsed = 0, timerId = 0, reloads = 0;
  Object.assign(window, {
    top: window,
    setTimeout(callback, delay) { timers.set(++timerId, { at: elapsed + delay, callback }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  });
  Object.assign(document, { visibilityState: 'visible', querySelector: selector => selector.startsWith('meta') ? {} : null });
  const location = { origin, pathname: '/', reload() { reloads++; } };
  const sessionStorage = storage ?? { getItem: () => null, setItem() {} };
  vm.runInNewContext(script, { window, document, location, navigator: { onLine: true }, sessionStorage,
    URL, AbortController, fetch, TextDecoder, performance: { now: () => elapsed } });
  return {
    document, reloads: () => reloads,
    async advance(ms) {
      const until = elapsed + ms;
      for (;;) {
        const first = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!first || first[1].at > until) break;
        timers.delete(first[0]); elapsed = first[1].at; first[1].callback();
        await setImmediate();
      }
      elapsed = until;
    },
  };
}

test('a successful response arriving after hide cannot navigate the page', async () => {
  let signal, deliver;
  const h = start((_url, options) => { signal = options.signal; return new Promise(resolve => { deliver = resolve; }); });
  await h.advance(1000);
  h.document.visibilityState = 'hidden'; h.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(signal.aborted, true);
  deliver(entryResponse()); await setImmediate();
  assert.equal(h.reloads(), 0);
});

test('readable session storage that rejects writes still spaces automatic navigations', async () => {
  const h = start(async () => entryResponse(), { getItem: () => null, setItem() { throw new Error('QuotaExceeded'); } });
  await h.advance(59_999); assert.equal(h.reloads(), 0);
  await h.advance(60_000); assert.equal(h.reloads(), 1);
});
