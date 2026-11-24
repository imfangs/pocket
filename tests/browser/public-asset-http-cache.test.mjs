import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { extname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium, webkit } from 'playwright';
import { engines } from './fixture.mjs';
import { parseStaticHeaders } from './headers.mjs';
import { buildWorkerSource, readPublicBuildAssetPolicy } from '../../bin/prepare-pages.mjs';
import { defaultClientConfig, serializeClientConfig } from '../../shared/client-config.mjs';

const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

// A real loopback HTTP origin, not Playwright routing. Browser HTTP caches stay
// enabled, and all APIs are synthetic. A seed warms the previous max-age=0
// policy before two separate document navigations exercise the candidate.
async function fixture() {
  const dist = realpathSync(process.env.POCKET_BROWSER_DIST || '.local/qa/browser-dist');
  const policy = readPublicBuildAssetPolicy(dist), assetPaths = new Set(policy.paths);
  const headersFor = parseStaticHeaders(readFileSync(resolve(dist, '_headers'), 'utf8'));
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(buildWorkerSource(defaultClientConfig, policy)).toString('base64'))).default;
  const requests = [], internalRequests = [], failures = [];
  let origin, candidate = false;
  const server = createServer(async (incoming, outgoing) => {
    try {
      const url = new URL(incoming.url, origin), path = url.pathname;
      const record = { path, method: incoming.method, candidate, conditional: incoming.headers['if-none-match'] ?? null,
        acceptEncoding: incoming.headers['accept-encoding'] ?? null };
      requests.push(record);
      const input = new Request(url, { method: incoming.method, headers: incoming.headers });
      let response;
      if (path === '/cache-seed') response = new Response('<!doctype html><title>Cache seed</title>', {
        headers: { ...headersFor('/'), 'Content-Type': 'text/html', 'Cache-Control': 'no-store' },
      });
      else if (path === '/api/auth/status') {
        assert.equal(incoming.method, 'GET');
        response = new Response('{"authenticated":false}', { headers: {
          'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Pocket-Machine': 'local',
        } });
      } else {
        assert.equal(path.startsWith('/api/'), false, 'No other API or native action is implemented');
        const assets = { fetch: async request => {
          const pathname = new URL(request.url).pathname;
          let bytes, type;
          if (pathname === '/client-config.js') { bytes = Buffer.from(serializeClientConfig(defaultClientConfig)); type = 'text/javascript'; }
          else {
            const file = realpathSync(resolve(dist, '.' + (pathname === '/' ? '/index.html' : pathname)));
            assert.ok(file.startsWith(dist + sep), 'Only files inside this build are available');
            bytes = readFileSync(file); type = mime[extname(file)] || 'application/octet-stream';
          }
          const etag = '"' + createHash('sha256').update(bytes).digest('hex') + '"';
          const listed = assetPaths.has(pathname);
          // ASSETS does not apply _headers to a Worker response. Omit them for
          // routed assets so this checks the actual Worker's policy copy.
          const headers = { ...(candidate && listed ? {} : headersFor(pathname)), 'Content-Type': type,
            'Content-Length': String(bytes.length), ETag: etag, Vary: 'Accept-Encoding',
            'Cache-Control': listed ? 'public, max-age=0, must-revalidate' : 'no-store' };
          const notModified = request.headers.get('If-None-Match') === etag;
          internalRequests.push({ path: pathname, method: request.method, conditional: request.headers.get('If-None-Match'),
            status: notModified ? 304 : 200, candidate });
          return new Response(notModified || request.method === 'HEAD' ? null : bytes, { status: notModified ? 304 : 200, headers });
        } };
        response = candidate && assetPaths.has(path) ? await worker.fetch(input, { ASSETS: assets }) : await assets.fetch(input);
      }
      record.responsePolicy = response.headers.get('Cache-Control');
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(incoming.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      failures.push(error.stack || String(error));
      outgoing.writeHead(500, { 'Cache-Control': 'no-store' }); outgoing.end('Synthetic fixture rejected request');
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, policy, requests, internalRequests, failures,
    listening() { return server.listening; },
    enableCandidate() { candidate = true; },
    count(path, method = 'GET') { return requests.filter(r => r.path === path && r.method === method).length; },
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
  };
}

async function withHttpCacheFixture(engine, run, { onResources = () => {},
  launch = (profile, options) => ({ chromium, webkit })[engine].launchPersistentContext(profile, options) } = {}) {
  let h, profile, context;
  try {
    h = await fixture(); profile = mkdtempSync(join(tmpdir(), 'pocket-http-cache-'));
    onResources({ h, profile });
    // A dedicated persistent test profile enables normal WebKit HTTP caching.
    context = await launch(profile, { headless: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block', locale: 'en-US' });
    return await run(h, context);
  } finally {
    try { await context?.close(); }
    finally { try { await h?.close(); } finally { if (profile) rmSync(profile, { recursive: true, force: true }); } }
  }
}

test('a rejected browser launch closes the owned HTTP server and removes its temporary profile', async () => {
  const error = new Error('Synthetic browser unavailable'); let owned;
  await assert.rejects(withHttpCacheFixture('chromium', () => assert.fail('Browser was not started'), {
    onResources: resources => { owned = resources; }, launch: async () => { throw error; },
  }), e => e === error);
  assert.equal(owned.h.listening(), false); assert.equal(existsSync(owned.profile), false);
});

for (const engine of engines) test(`${engine}: real HTTP cache migrates old zero-age assets and a second navigation uses zero asset GETs`, { timeout: 45000 }, async () => {
  const report = await withHttpCacheFixture(engine, async (h, context) => {
  const errors = [];
  const open = async path => {
    const page = await context.newPage(); page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => assert.equal(new URL(request.url()).origin, h.origin, 'No request leaves the HTTP fixture'));
    await page.goto(h.origin + path); return page;
  };
  const fetchAssets = async page => page.evaluate(async paths => {
    await Promise.all(paths.map(async path => {
      const response = await fetch(path); if (!response.ok) throw Error('Synthetic asset unavailable');
      await response.arrayBuffer();
    }));
  }, h.policy.paths);
  const version = async page => page.evaluate(async () => (await fetch('/pocket-version.json', { cache: 'no-store' })).json());
    const seed = await open('/cache-seed'); await fetchAssets(seed);
    for (const path of h.policy.paths) assert.equal(h.count(path), 1, 'Seed downloaded the previous zero-age response');
    h.enableCandidate();
    const first = await open('/'); await first.locator('#passphrase').waitFor();
    await seed.close();
    const manifest = await version(first); assert.deepEqual(manifest.assets, h.policy.paths);
    await fetchAssets(first);
    for (const path of h.policy.paths) assert.ok(h.count(path) >= 2, 'Candidate fetched the expired old resource');
    const migrated = h.internalRequests.filter(r => r.candidate && h.policy.paths.includes(r.path));
    assert.ok(migrated.length >= h.policy.paths.length);
    assert.ok(migrated.every(r => r.status === 200 && r.conditional === null), 'Conditional migration checked complete 200 responses');
    const browserConditions = h.requests.filter(r => r.candidate && h.policy.paths.includes(r.path) && r.conditional !== null);
    assert.ok(browserConditions.length > 0, 'The browser actually revalidated its seeded zero-age cache');
    const before = Object.fromEntries(h.policy.paths.map(path => [path, h.count(path)]));
    // Keep the context alive between documents. WebKit's ephemeral context can
    // discard its memory HTTP cache when its final page is closed; that is a
    // browser-process lifecycle boundary, not a normal warm navigation.
    const second = await open('/'); await second.locator('#passphrase').waitFor();
    await first.close();
    assert.equal((await version(second)).id, manifest.id); await fetchAssets(second);
    const misses = h.policy.paths.filter(path => h.count(path) !== before[path]);
    if (misses.length) console.log(JSON.stringify({ engine, misses, exampleRequests: h.requests.filter(r => r.path === misses[0]) }));
    for (const path of h.policy.paths) assert.equal(h.count(path), before[path], 'Warm second navigation performed zero GETs for ' + path);
    assert.equal(h.count('/'), 2); assert.equal(h.count('/client-config.js'), 2); assert.equal(h.count('/pocket-version.json'), 2);
    // Safe update checks still reach the real HTTP server, despite a warm GET.
    const probe = await second.evaluate(async path => {
      const response = await fetch(path, { method: 'HEAD', cache: 'no-store' });
      return { status: response.status, type: response.headers.get('Content-Type'), policy: response.headers.get('Cache-Control') };
    }, h.policy.paths.find(path => path.endsWith('.js')));
    assert.equal(probe.status, 200); assert.match(probe.type, /javascript/); assert.match(probe.policy, /immutable/);
    assert.equal(h.count(h.policy.paths.find(path => path.endsWith('.js')), 'HEAD'), 1);
    assert.deepEqual(h.failures, []); assert.deepEqual(errors, []);
    return { engine, build: manifest.id,
        interceptionUsed: false, serviceWorkersUsed: false, persistentSyntheticProfileRemovedOnCleanup: true,
        assetPaths: h.policy.paths, priorZeroAgeBrowserRevalidations: browserConditions.length,
        migrated200Responses: migrated.length, secondNavigationAssetGets: misses.length,
        htmlGets: h.count('/'), configGets: h.count('/client-config.js'), versionGets: h.count('/pocket-version.json'),
        freshAssetHeadRequests: 1, errors, failures: h.failures, phoneAcceptanceClaimed: false };
  });
  if (process.env.POCKET_HTTP_CACHE_REPORT) {
    const directory = resolve(process.env.POCKET_HTTP_CACHE_REPORT); mkdirSync(directory, { recursive: true });
    writeFileSync(resolve(directory, engine + '.json'), JSON.stringify(report, null, 2) + '\n');
  }
});
