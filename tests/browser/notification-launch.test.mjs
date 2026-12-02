import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createPublicStatic } from '../../relay/static.mjs';
import { engines, ids } from './fixture.mjs';
import clientProfile from '../fixtures/client-profile.json' with { type: 'json' };

// Only the two OS boundaries are simulated: a notification click and an
// installed host that opens its manifest start_url and returns no WindowClient.
const platformShim = `
  self.addEventListener('message', event => {
    if (event.data?.type !== 'fixture-click' || new URL(event.source.url).pathname !== '/fixture-control') return;
    const click = new Event('notificationclick');
    click.notification = { data: event.data.target, close() {} };
    click.waitUntil = promise => event.waitUntil(promise.then(() => event.source.postMessage({clickFinished:true})));
    self.dispatchEvent(click);
  });
  self.clients.openWindow = async target => {
    const windows = await self.clients.matchAll({type:'window',includeUncontrolled:true});
    windows.find(client => new URL(client.url).pathname === '/fixture-control').postMessage({ requested: target });
    return null;
  };
`;

async function createFixture(t, engine) {
  const staticFiles = createPublicStatic({
    dist: process.env.POCKET_BROWSER_DIST || '.local/qa/browser-dist',
    client: { ...clientProfile, publicOrigin: null },
  });
  const requests = [], failures = [];
  let origin, mainGate;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      if (url.pathname === '/fixture-control') {
        res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<title>Launcher</title>'); return;
      }
      if (url.pathname.startsWith('/api/')) {
        const machine = url.pathname.startsWith('/api/machines/wandou/') ? 'wandou' : 'ged';
        const path = url.pathname.replace('/api/machines/wandou/', '/api/');
        requests.push({ machine, path, method: req.method });
        const threads = Object.values(ids).map(id => ({
          id, hostId: 'local', title: machine + ' ' + (id === ids.empty ? 'target' : 'other'), titleRevision: 0,
          cwd: '/synthetic', projectId: 'fixture', projectName: 'Fixture', source: 'app', createdAt: 1, updatedAt: 1,
          archived: false, hiddenRevision: 0, intent: 'none', groupIds: [], revision: 0,
        }));
        const catalog = { threads, groups: [], projects: [], sourceInfo: {scope: 'fixture', syncedAt: Date.now()}, sourceError: null, csrfToken: 'fixture-token' };
        const data = path === '/api/auth/status' ? { authenticated: true }
          : ['/api/catalog','/api/sync'].includes(path) ? catalog
          : path.endsWith('/transcript') || path.endsWith('/history') ? { source:'desktop', resumeState:'resumed', runtime:'idle', canSend:true, canQueue:true, messages:[], pendingRequests:[], asyncQuestions:[], outbox:[] }
          : path.endsWith('/connection') ? {status:'connected', checkedAt:Date.now()}
          : path.endsWith('/attachments') ? {attachments:[]}
          : path.endsWith('/task-statuses') ? {available:true, states:[]}
          : path.endsWith('/task-operations') ? {operations:[]} : {available:false,enabled:false};
        assert.ok(req.method === 'GET' || req.method === 'POST' && path === '/api/sync');
        res.writeHead(200, { 'Content-Type':'application/json', 'X-Pocket-Machine': machine }); res.end(JSON.stringify(data)); return;
      }
      if (mainGate && /^\/assets\/main-[^/]+\.js$/.test(url.pathname)) {
        mainGate.entered(); await mainGate.paused;
      }
      const response = await staticFiles.response(new Request(url, { method: req.method }));
      const headers = Object.fromEntries(response.headers);
      if (headers['content-security-policy']) headers['content-security-policy'] += ", connect-src 'self'";
      const bytes = Buffer.from(await response.arrayBuffer());
      if (url.pathname === '/sw.js') delete headers['content-length'];
      res.writeHead(response.status, headers);
      res.end(url.pathname === '/sw.js' ? bytes.toString() + platformShim : bytes);
    } catch (error) { failures.push(String(error)); res.destroy(error); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    assert.deepEqual(failures, []);
  });
  browser = await ({ chromium, webkit })[engine].launch();
  const context = await browser.newContext({ viewport: {width:390,height:844}, isMobile:true, serviceWorkers:'allow' });
  await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', {configurable:true,value:true}));
  const control = await context.newPage();
  await control.goto(origin + '/fixture-control');
  await control.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready; });
  await control.waitForFunction(() => navigator.serviceWorker.controller);
  async function simulateClick(machineId) {
    return control.evaluate(({machineId,threadId}) => new Promise(resolve => {
      navigator.serviceWorker.addEventListener('message', event => resolve(event.data.requested), {once:true});
      navigator.serviceWorker.controller.postMessage({type:'fixture-click',target:{ machineId, threadId }});
    }), {machineId,threadId:ids.empty});
  }
  function pauseMain() {
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const paused = new Promise(resolve => { release = resolve; });
    mainGate = {entered, paused};
    return {started, release};
  }
  return { context, control, origin, simulateClick, requests, pauseMain };
}

for (const engine of engines) {
  test(`${engine}: a new installed window can recover through its active Pocket registration before it sees a controller`, {timeout:30000}, async t => {
    const h = await createFixture(t, engine);
    await h.control.evaluate(() => localStorage.setItem('pocket.machine.v1', 'wandou'));
    await h.simulateClick('ged');
    const page = await h.context.newPage();
    // An activated registration can exist before this window has a controller.
    await page.addInitScript(() => Object.defineProperty(navigator.serviceWorker, 'controller', {configurable:true, get:() => null}));
    await page.goto(h.origin + '/', {waitUntil:'domcontentloaded'});
    await page.locator('.inspector-title-trigger').filter({hasText:'ged target'}).waitFor({timeout:6000});
    assert.equal(new URL(page.url()).searchParams.get('task'), ids.empty);
    assert.ok(h.requests.length && h.requests.every(r => r.machine === 'ged'));
  });
  test(`${engine}: a direct chat link starts authentication while its installed window is still hidden`, {timeout:30000}, async t => {
    const h = await createFixture(t, engine);
    const page = await h.context.newPage();
    await page.addInitScript(() => Object.defineProperty(document, 'visibilityState', {configurable:true, value:'hidden'}));
    const target = h.origin + '/?machine=ged&task=' + ids.regular;
    const [auth] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/auth/status', {timeout:6000}),
      page.goto(target, {waitUntil:'domcontentloaded'}),
    ]);
    assert.ok(auth.ok());
    assert.equal(page.url(), target);
  });
  test(`${engine}: cold notification opens its conversation when the installed host launches the bare start URL`, {timeout:30000}, async t => {
    const h = await createFixture(t, engine);
    // Last used Mac has the same thread IDs. It must never receive the Ged read.
    await h.control.evaluate(() => localStorage.setItem('pocket.machine.v1', 'wandou'));
    assert.equal(await h.simulateClick('ged'), '/?task=' + ids.empty);
    const page = await h.context.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
      window.addEventListener('load', () => setTimeout(() => {
        delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'));
      }, 400));
    });
    await page.goto(h.origin + '/');
    await page.locator('.task-select[data-thread-id]').first().waitFor();
    await page.locator('.inspector-title-trigger').filter({hasText:'ged target'}).waitFor({timeout:3500});
    const url = new URL(page.url());
    assert.equal(url.searchParams.get('machine'), 'ged'); assert.equal(url.searchParams.get('task'), ids.empty);
    assert.ok(h.requests.some(row => row.machine === 'ged' && row.path.includes(ids.empty)));
    assert.ok(h.requests.every(row => row.machine === 'ged'));
    await page.locator('[data-inspector-close]').click(); await page.locator('.inspector').waitFor({state:'detached'}); await page.reload();
    await page.locator('.task-select[data-thread-id]').first().waitFor(); assert.equal(await page.locator('.inspector').count(),0);
    await page.close();
    const later = await h.context.newPage(); await later.goto(h.origin + '/');
    await later.locator('.task-select[data-thread-id]').first().waitFor(); assert.equal(await later.locator('.inspector').count(),0);
  });
  test(`${engine}: opening another Mac from a notification preserves the running page and its draft`, {timeout:30000}, async t => {
    const h = await createFixture(t, engine);
    const first = await h.context.newPage(); await first.goto(h.origin + '/?machine=ged&task=' + ids.regular);
    const draft = first.locator('.conversation-composer textarea');
    await draft.fill('Unsent fixture draft'); await draft.blur();
    assert.equal(await h.simulateClick('wandou'), '/?machine=wandou&task=' + ids.empty);
    const launched = await h.context.newPage(); await launched.goto(h.origin + '/');
    await launched.locator('.inspector-title-trigger').filter({hasText:'wandou target'}).waitFor();
    assert.equal(new URL(launched.url()).searchParams.get('machine'),'wandou');
    assert.equal(await draft.inputValue(),'Unsent fixture draft');
    assert.equal(new URL(first.url()).searchParams.get('task'),ids.regular);
  });
  test(`${engine}: a notification during application startup reaches the enumerated window before its React listener mounts`, {timeout:30000}, async t => {
    const h = await createFixture(t, engine), gate = h.pauseMain();
    t.after(() => gate.release());
    const page = await h.context.newPage();
    await page.goto(h.origin + '/', {waitUntil:'commit'});
    await gate.started;
    await page.evaluate(() => {
      navigator.serviceWorker.addEventListener('message', event => {
        if (event.data?.type === 'pocket-open-task') window.fixtureSawEarlyTask = true;
      });
    });
    await h.control.evaluate(target => {
      window.fixtureOpens = 0;
      navigator.serviceWorker.addEventListener('message', event => {
        if (event.data?.requested) window.fixtureOpens++;
        if (event.data?.clickFinished) window.fixtureSettled = true;
      });
      navigator.serviceWorker.controller.postMessage({type:'fixture-click',target});
    },{machineId:'ged',threadId:ids.empty});
    // The observer saw the real message, with no Pocket listener or acknowledgment yet.
    await page.waitForFunction(() => window.fixtureSawEarlyTask, null, {timeout:4000});
    gate.release(); await page.locator('.inspector-title-trigger').filter({hasText:'ged target'}).waitFor();
    await h.control.waitForFunction(() => window.fixtureSettled);
    assert.equal(await h.control.evaluate(() => window.fixtureOpens),0);
  });
}
