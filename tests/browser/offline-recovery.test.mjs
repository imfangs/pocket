import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createPublicStatic } from '../../relay/static.mjs';
import { defaultClientConfig } from '../../shared/client-config.mjs';
import { engines } from './fixture.mjs';

const destination = '/?machine=second&task=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa#review';
const shell = 'meta[name="pocket-offline-shell"]';
const entry = 'meta[name="pocket-build"]';

async function setup(t, engine) {
  const calls = [], failures = [];
  const staticFiles = createPublicStatic({
    dist: process.env.POCKET_BROWSER_DIST || '.local/qa/browser-dist',
    client: { ...defaultClientConfig, machines: [...defaultClientConfig.machines, { id: 'second', label: 'Second' }] },
  });
  // The relay serves the actual worker, HTTP security headers, offline document
  // and build assets. Only the gateway outage and anonymous login are synthetic.
  const fixture = { mode: 'online', calls };
  let origin, browser;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      const call = { path: url.pathname, query: url.search, method: req.method, cookie: req.headers.cookie, referer: req.headers.referer };
      calls.push(call);
      if (fixture.mode === 'disconnected') { req.socket.destroy(); return; }
      let response;
      if (url.pathname === '/install-fixture') {
        response = new Response('<!doctype html><title>Install Pocket worker</title>', { headers: { 'Content-Type': 'text/html' } });
      } else if (url.pathname.startsWith('/api/')) {
        response = Response.json({ authenticated: false }, { headers: { 'X-Pocket-Machine': 'second' } });
      } else if (fixture.mode === 'unavailable' || (fixture.mode === 'flapping' && url.search)) {
        response = new Response('Gateway unavailable', { status: 503 });
      } else if (fixture.mode === 'portal') {
        response = new Response('<!doctype html><title>Network login</title>', { headers: { 'Content-Type': 'text/html' } });
      } else {
        response = await staticFiles.response(new Request(url, { method: req.method, headers: req.headers }));
      }
      const headers = Object.fromEntries(response.headers);
      // Constrain even a developer's telemetry-enabled build to the fixture.
      if (headers['content-security-policy']) headers['content-security-policy'] += ", connect-src 'self'";
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      failures.push(String(error));
      res.destroy();
    }
  });
  const profile = mkdtempSync(join(tmpdir(), 'pocket-offline-worker-'));
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
      rmSync(profile, { recursive: true, force: true });
    }
    assert.deepEqual(failures, []);
    assert.ok(calls.every(c => c.method === 'GET' && (!c.path.startsWith('/api/') || c.path.endsWith('/auth/status'))),
      'The fixture permits only GET requests and anonymous auth status after application startup');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await ({ chromium, webkit })[engine].launchPersistentContext(profile, {
    headless: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'allow', locale: 'en-US',
  });
  const page = browser.pages()[0] || await browser.newPage();
  page.setDefaultTimeout(10000);
  await browser.addCookies([{ name: 'fixture-cookie', value: 'omit-on-probe', url: origin }]);
  await page.goto(origin + '/install-fixture');
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  return Object.assign(fixture, { page, url: origin + destination });
}

for (const engine of engines) {
  test(`${engine}: a real offline shell automatically returns to its original machine and task after a gateway outage`, { timeout: 45000 }, async t => {
    const h = await setup(t, engine);
    h.mode = 'unavailable';
    await h.page.goto(h.url);
    await h.page.locator(shell).waitFor({ state: 'attached' });
    assert.equal(h.page.url(), h.url);
    assert.equal(await h.page.locator('a.retry').getAttribute('href'), '');
    const recoveryRequestStart = h.calls.length;
    h.mode = 'online';
    await h.page.locator(entry).waitFor({ state: 'attached', timeout: 12000 });
    assert.equal(h.page.url(), h.url);
    const recent = h.calls.slice(recoveryRequestStart);
    const probe = recent.find(c => ['/', '/index.html'].includes(c.path) && !c.query);
    assert.ok(probe, 'Public app shell was checked without machine or task identifiers');
    assert.equal(probe.cookie, undefined);
    assert.equal(probe.referer, undefined);
    assert.equal(recent.filter(c => c.path === '/' && c.query).length, 1, 'One return navigation');
    const stored = await h.page.evaluate(async () => {
      const urls = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) urls.push(new URL(request.url).pathname);
      }
      return urls;
    });
    assert.ok(stored.some(path => /^\/assets\/offlineRecovery-[A-Za-z0-9_-]{8}\.js$/.test(path)), 'Recovery script is actually in the worker cache');
    assert.ok(stored.every(path => !path.startsWith('/api/')));
    // Once the real application has rendered, the next outage is independent.
    // A cooldown surviving app startup would strand this second visit for a minute.
    await h.page.locator('#passphrase').waitFor();
    h.mode = 'unavailable';
    await h.page.reload();
    await h.page.locator(shell).waitFor({ state: 'attached' });
    const secondAttempt = h.calls.length;
    h.mode = 'online';
    await h.page.locator('#passphrase').waitFor({ timeout: 12000 });
    assert.equal(h.page.url(), h.url);
    assert.equal(h.calls.slice(secondAttempt).filter(c => c.path === '/' && c.query).length, 1);
  });

  test(`${engine}: a disconnected shell waits in the background, rejects a captive portal and keeps manual retry`, { timeout: 45000 }, async t => {
    const h = await setup(t, engine);
    await h.page.clock.install();
    h.mode = 'disconnected';
    await h.page.goto(h.url);
    await h.page.locator(shell).waitFor({ state: 'attached' });
    await h.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const lastCall = h.calls.length;
    h.mode = 'portal';
    await h.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await h.page.clock.fastForward(65000);
    assert.equal(h.calls.slice(lastCall).filter(c => c.path === '/' || c.path === '/index.html').length, 0, 'Hidden tabs never probe');
    const publicResponse = () => h.page.waitForResponse(r => {
      const url = new URL(r.url());
      return ['/', '/index.html'].includes(url.pathname) && !url.search && r.status() === 200;
    });
    const portalChecked = publicResponse();
    await h.page.evaluate(() => {
      delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await (await portalChecked).finished();
    // Seeing a second probe establishes that the first 200 did not cause a navigation.
    await (await publicResponse()).finished();
    assert.equal(await h.page.locator(shell).count(), 1);
    assert.ok(!h.calls.slice(lastCall).some(c => c.query || c.path.startsWith('/api/')));
    h.mode = 'online';
    await h.page.locator('a.retry').click();
    await h.page.locator(entry).waitFor({ state: 'attached' });
    assert.equal(h.page.url(), h.url, 'Manual retry also preserves the complete original location');
  });

  test(`${engine}: a successful public probe followed by another 503 does not cause a reload loop`, { timeout: 45000 }, async t => {
    const h = await setup(t, engine);
    await h.page.clock.install();
    h.mode = 'flapping';
    await h.page.goto(h.url);
    await h.page.locator(shell).waitFor({ state: 'attached' });
    await h.page.waitForEvent('framenavigated', frame => frame === h.page.mainFrame());
    await h.page.locator(shell).waitFor({ state: 'attached' });
    assert.equal(h.calls.filter(c => c.path === '/' && c.query).length, 2, 'Initial navigation and first recovery attempt');
    await h.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await h.page.clock.fastForward(10000);
    assert.equal(h.calls.filter(c => c.path === '/' && c.query).length, 2, 'No further navigation in the immediate retry window');
    assert.equal(await h.page.locator(shell).count(), 1);
    assert.ok(!h.calls.some(c => c.path.startsWith('/api/')));
  });
}
