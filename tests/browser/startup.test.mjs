import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { chromium, webkit } from 'playwright';
import { engines } from './fixture.mjs';
import { parseStaticHeaders } from './headers.mjs';
import { serializeClientConfig } from '../../shared/client-config.mjs';

const origin = 'https://pocket.test';
const profile = { schemaVersion: 1, defaultMachine: 'base-mac', machines: [
  { id: 'base-mac', label: 'Base Mac' }, { id: 'synthetic-mac', label: 'Synthetic Mac' },
], publicOrigin: null };
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const deferred = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

// All requests stay in this fresh synthetic browser context. Pending resources
// are never forwarded to a Mac, public entry, or an installed Service Worker.
async function startupHarness(engine, { paused = () => false, config = 'valid', reducedMotion = 'reduce', authenticated = false, clock = false } = {}) {
  const dist = realpathSync(process.env.POCKET_BROWSER_DIST || '.local/qa/browser-dist');
  const headersFor = parseStaticHeaders(readFileSync(resolve(dist, '_headers'), 'utf8'));
  const browser = await ({ chromium, webkit })[engine].launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN',
    reducedMotion, serviceWorkers: 'block', colorScheme: 'light' });
  const gate = deferred(), requests = [], errors = [];
  let closed = false;
  try {
    await context.addInitScript(() => {
      localStorage.setItem('pocket.theme', 'dark');
      localStorage.setItem('pocket.language.v1', 'en');
      sessionStorage.setItem('synthetic-unsent-draft', 'Retain my draft');
    });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      requests.push(url.pathname);
      assert.equal(url.origin, origin, 'No request can escape the synthetic origin');
      if (paused(url.pathname)) await gate.promise;
      if (closed) return;
      if (url.pathname === '/client-config.js') return route.fulfill({
        status: config === 'failed' ? 503 : 200, contentType: 'text/javascript',
        body: config === 'valid' ? serializeClientConfig(profile) : config === 'invalid' ? 'globalThis.POCKET_CLIENT_CONFIG = {schemaVersion:99};' : '/* no profile */',
      });
      if (url.pathname.startsWith('/api/')) {
        assert.equal(url.pathname, '/api/machines/synthetic-mac/auth/status', 'Only the loaded profile may select a Mac');
        return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'X-Pocket-Machine': 'synthetic-mac' }, body: JSON.stringify({ authenticated }) });
      }
      const file = realpathSync(resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname))));
      assert.ok(file.startsWith(dist + sep), 'Static assets stay inside the test build');
      await route.fulfill({ status: 200, contentType: mime[extname(file)] || 'application/octet-stream',
        headers: headersFor(url.pathname), body: readFileSync(file) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    if (clock) await page.clock.install();
    await page.goto(origin + '/?machine=synthetic-mac&task=a7100000-0000-4000-8000-000000000001', { waitUntil: 'commit' });
    return { page, requests, errors, release: gate.release, async close() {
      closed = true; gate.release(); await context.close(); await browser.close();
    } };
  } catch (error) {
    closed = true; gate.release(); await context.close(); await browser.close(); throw error;
  }
}

async function assertPaintedBoot(h, engine, background = 'rgb(17, 19, 24)') {
  await h.page.locator('#pocket-boot').waitFor({ timeout: 1800 });
  const appearance = await h.page.locator('#pocket-boot').evaluate(node => {
    const style = getComputedStyle(node), box = node.getBoundingClientRect();
    return { position: style.position, background: style.backgroundColor, width: box.width, height: box.height };
  });
  assert.deepEqual(appearance, { position: 'fixed', background, width: 390, height: 844 });
  assert.equal(await h.page.getByRole('link', { name: 'Reopen' }).isVisible(), true, 'A stalled load keeps the existing retry link');
  assert.equal(await h.page.locator('#pocket-boot').getAttribute('aria-label'), 'Opening Pocket');
  assert.equal(await h.page.locator('#root').evaluate(node => node.childElementCount), 0);
  assert.equal(h.requests.some(path => path.startsWith('/api/')), false, 'Pending resources cannot enter the application');
  if (engine === 'chromium') await h.page.waitForFunction(() => performance.getEntriesByName('first-contentful-paint').length > 0, undefined, { timeout: 1800 });
}

for (const engine of engines) {
  test(`${engine}: a stalled first App import fails explicitly and a late module cannot mount`, { timeout: 15000 }, async () => {
    const h = await startupHarness(engine, { authenticated: true, clock: true,
      paused: path => /^\/assets\/App-[^/]+\.js$/.test(path) });
    try {
      await h.page.waitForFunction(() => document.documentElement.lang === 'en');
      await h.page.waitForFunction(() => document.getElementById('root').childElementCount > 0);
      while (!h.requests.some(path => /^\/assets\/App-[^/]+\.js$/.test(path))) await h.page.waitForTimeout(20);
      assert.equal(await h.page.locator('#pocket-boot').isVisible(), true);
      await h.page.clock.fastForward(21000);
      await h.page.getByRole('heading', { name: "Couldn't open Pocket" }).waitFor();
      assert.equal(await h.page.getByRole('button', { name: 'Reload Pocket' }).isVisible(), true);
      await h.page.waitForFunction(() => document.getElementById('pocket-boot').hidden);
      assert.equal(h.requests.filter(path => path.startsWith('/api/')).length, 1, 'No catalog or task read starts while App is unavailable');
      h.release();
      await h.page.waitForLoadState('networkidle');
      assert.equal(await h.page.getByRole('heading', { name: "Couldn't open Pocket" }).isVisible(), true, 'A late module cannot take over the timed-out startup');
      assert.equal(h.requests.filter(path => path.startsWith('/api/')).length, 1);
      assert.equal(await h.page.evaluate(() => sessionStorage.getItem('synthetic-unsent-draft')), 'Retain my draft');
      assert.equal(await h.page.evaluate(() => location.search), '?machine=synthetic-mac&task=a7100000-0000-4000-8000-000000000001');
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });

  test(`${engine}: the HTML boot shell paints before the startup module responds`, { timeout: 12000 }, async () => {
    const h = await startupHarness(engine, { paused: path => path.startsWith('/assets/') && path.endsWith('.js') });
    try {
      await assertPaintedBoot(h, engine, 'rgb(247, 249, 252)');
      assert.equal(h.requests.includes('/client-config.js'), false, 'The HTML shell does not depend on bootstrap execution');
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });

  for (const [name, paused] of [
    ['client profile', path => path === '/client-config.js'],
    ['application stylesheet', path => path.startsWith('/assets/') && path.endsWith('.css')],
  ]) test(`${engine}: the boot shell paints while the ${name} never responds`, { timeout: 12000 }, async () => {
    const h = await startupHarness(engine, { paused });
    try {
      await h.page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && document.documentElement.lang === 'en', undefined, { timeout: 1800 });
      await assertPaintedBoot(h, engine);
      const original = await h.page.locator('#pocket-boot').elementHandle();
      h.release();
      await h.page.locator('.access-screen input').waitFor({ timeout: 8000 });
      assert.equal(await original.evaluate(node => node === document.getElementById('pocket-boot')), true, 'The loading handoff retains the original shell node');
      await h.page.waitForFunction(() => document.getElementById('pocket-boot').hidden);
      assert.equal(await h.page.evaluate(() => sessionStorage.getItem('synthetic-unsent-draft')), 'Retain my draft');
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });

  for (const config of ['failed', 'missing', 'invalid']) test(`${engine}: the ${config} client profile cannot fall back to another Mac`, { timeout: 12000 }, async () => {
    const h = await startupHarness(engine, { config, reducedMotion: 'no-preference' });
    try {
      await h.page.waitForLoadState('domcontentloaded');
      await h.page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && document.documentElement.lang === 'en');
      await h.page.locator('#pocket-boot[data-startup-state="unavailable"]').waitFor();
      await assertPaintedBoot(h, engine);
      assert.equal(h.requests.some(path => /^\/assets\/main-.*\.js$/.test(path)), false, 'Main code is not requested without a successfully loaded profile');
      assert.equal(await h.page.getByRole('link', { name: 'Reopen' }).getAttribute('href'), '', 'Explicit retry preserves the current deep link');
      assert.equal(await h.page.evaluate(() => sessionStorage.getItem('synthetic-unsent-draft')), 'Retain my draft');
    } finally { await h.close(); }
  });
}
