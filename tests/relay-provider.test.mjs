import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { gzipSync, gunzipSync } from 'node:zlib';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRelay } from '../relay/server.mjs';
import { normalizeRelayConfig } from '../relay/config.mjs';
import { makeApp } from '../server/index.mjs';
import { normalizeDeploymentConfig } from '../server/deployment-config.mjs';
import { setupPocket, readPocketConfig } from '../bin/pocket-config.mjs';
import { archiveRelayPackage, packageRelay } from '../bin/package-relay.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { buildWorkerSource } from '../bin/prepare-pages.mjs';

const primary = 'https://primary.example.com', secondary = 'https://pocket.example.com';
const task = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', file = 'b'.repeat(64);
function publicBuild(t) {
  const dist = mkdtempSync(join(tmpdir(), 'pocket-relay-public-')); t.after(() => rmSync(dist, { recursive: true, force: true }));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<meta name="pocket-build" content="' + 'c'.repeat(64) + '"><h1>Pocket</h1>');
  writeFileSync(join(dist, 'pocket-version.json'), JSON.stringify({ id: 'c'.repeat(64), assets: ['/assets/app-AbCdEf12.js'] }));
  writeFileSync(join(dist, '_headers'), readFileSync(new URL('../public/_headers', import.meta.url)));
  writeFileSync(join(dist, 'assets/app-AbCdEf12.js'), 'export const publicAsset=true;');
  writeFileSync(join(dist, 'assets/pdf.worker.min-AbCdEf12.mjs'), 'export const pdfWorker=true;');
  writeFileSync(join(dist, 'html-preview-shell.html'), '<h1>isolated preview</h1>');
  writeFileSync(join(dist, 'sw.js'), '// public shell');
  writeFileSync(join(dist, '_worker.js'), 'PRIVATE_WORKER'); writeFileSync(join(dist, '_routes.json'), 'PRIVATE_ROUTES');
  writeFileSync(join(dist, 'private.json'), 'PRIVATE_CONFIG');
  return dist;
}
async function fakeMac(t, id) {
  const state = { calls: [], writes: 0, receipts: new Map(), canceled: 0, delayedFinished: 0 }, gzip = gzipSync(Buffer.from('{"threads":["synthetic"]}'));
  const server = http.createServer(async (req, res) => {
    state.calls.push({ path: req.url, method: req.method, headers: req.headers });
    res.setHeader('X-Pocket-Machine', id); res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/api/catalog') { res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': gzip.length }); res.end(gzip); }
    else if (req.url === '/api/auth/login') {
      for await (const _ of req) {};
      res.setHeader('Set-Cookie', ['navigator_session=synthetic; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; Secure; SameSite=Strict; Path=/', 'unrelated=never-forward']);
      res.end('{"authenticated":true}');
    } else if (req.url === `/api/tasks/${task}/messages` && req.method === 'POST') {
      let text = ''; for await (const b of req) text += b; const input = JSON.parse(text); state.writes++; state.receipts.set(input.requestId, { requestId: input.requestId, status: 'accepted' });
      req.socket.destroy();
    } else if (req.url.startsWith(`/api/tasks/${task}/requests/`)) res.end(JSON.stringify(state.receipts.get(req.url.split('/').at(-1))));
    else if (req.url === '/api/delayed-write') {
      for await (const _ of req) {}; state.writes++;
      setTimeout(() => { state.delayedFinished++; res.end('{"accepted":true}'); }, 80);
    } else if (req.url === '/api/never-headers') { /* Deadline closes this synthetic request. */ }
    else if (req.url.startsWith(`/api/tasks/${task}/files/${file}?video=1`)) {
      if (req.url.includes('wrong=1')) res.setHeader('X-Pocket-Machine', 'other');
      res.writeHead(req.url.includes('failed=1') ? 500 : 206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-999/1000' });
      const timer = setInterval(() => res.write(Buffer.alloc(64)), 20);
      res.on('close', () => { clearInterval(timer); state.canceled++; });
    } else if (req.url === '/api/wrong-machine') { res.setHeader('X-Pocket-Machine', 'other'); res.end('{}'); }
    else res.end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  return { state, gzip, origin: 'http://127.0.0.1:' + server.address().port };
}
async function gateway(t, runtimeOptions) {
  const one = await fakeMac(t, 'one'), two = await fakeMac(t, 'two'), dist = publicBuild(t);
  const config = { schemaVersion: 1, port: 4398, dist, client: { schemaVersion: 1, defaultMachine: 'one',
    machines: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }], publicOrigin: secondary }, upstreams: { one: one.origin, two: two.origin } };
  const relay = makeRelay(config, runtimeOptions); relay.server.listen(0, '127.0.0.1'); await once(relay.server, 'listening');
  t.after(() => { relay.server.closeAllConnections(); relay.stop(); });
  const request = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ hostname: '127.0.0.1', port: relay.server.address().port, path, method,
      headers: { Host: 'pocket.example.com', 'X-Forwarded-Proto': 'https', ...headers } }, response => {
      const chunks = []; response.on('data', b => chunks.push(b)); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
    }); r.on('error', reject); r.end(body);
  });
  return { one, two, relay, request, config, dist };
}

test('relay configuration accepts only complete private literal-loopback mappings', t => {
  const dist = publicBuild(t), valid = { schemaVersion: 1, port: 8086, dist,
    client: { schemaVersion: 1, defaultMachine: 'one', machines: [{ id: 'one', label: 'One' }], publicOrigin: secondary }, upstreams: { one: 'http://127.0.0.1:24001' } };
  assert.equal(normalizeRelayConfig(valid).upstreams.one, valid.upstreams.one);
  for (const value of ['http://remote.example.com:24001', 'http://localhost:24001', 'http://user:secret@127.0.0.1:24001', 'http://127.0.0.1:24001/path', 'http://127.0.0.1:24001?x=1'])
    assert.throws(() => normalizeRelayConfig({ ...valid, upstreams: { one: value } }), /Invalid Pocket relay/);
  assert.throws(() => normalizeRelayConfig({ ...valid, upstreams: {} }), /Invalid/);
});

test('raw gateway preserves gzip bytes/length, strict machine identity and selected multi-machine cookies', async t => {
  const h = await gateway(t);
  const catalog = await h.request('/api/machines/two/catalog', { headers: { 'Accept-Encoding': 'gzip', Cookie: 'navigator_session=first; navigator_session_two=second', Authorization: 'Bearer local-only', 'CF-Connecting-IP': '203.0.113.9' } });
  assert.equal(catalog.status, 200); assert.equal(catalog.headers['content-encoding'], 'gzip');
  assert.equal(Number(catalog.headers['content-length']), h.two.gzip.length); assert.deepEqual(catalog.bytes, h.two.gzip); assert.match(gunzipSync(catalog.bytes).toString(), /synthetic/);
  const incoming = h.two.state.calls[0]; assert.equal(incoming.headers.cookie, 'navigator_session=second'); assert.equal(incoming.headers.authorization, undefined); assert.equal(incoming.headers['cf-connecting-ip'], undefined);
  assert.equal(incoming.headers.host, 'pocket.example.com'); assert.equal(incoming.headers['x-forwarded-proto'], 'https');
  const login = await h.request('/api/machines/two/auth/login', { method: 'POST', headers: { Origin: secondary, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(login.headers['set-cookie'].length, 1); assert.match(login.headers['set-cookie'][0], /^navigator_session_two=/); assert.match(login.headers['set-cookie'][0], /Expires=Wed, 01 Jan/);
  assert.equal((await h.request('/api/wrong-machine')).status, 503);
});

test('gateway rejects wrong entry protocol/port, cross-origin writes, encoded machine aliases and public registration before forwarding', async t => {
  const h = await gateway(t);
  for (const headers of [{ Host: 'pocket.example.com:8443' }, { 'X-Forwarded-Proto': 'http' }, { Host: 'primary.example.com' }]) assert.equal((await h.request('/api/health', { headers })).status, 403);
  assert.equal((await h.request('/api/auth/login', { method: 'POST', headers: { Origin: primary }, body: '{}' })).status, 403);
  assert.equal((await h.request('/api/machines/%74wo/catalog')).status, 400);
  assert.equal((await h.request('/api/relay/register', { method: 'POST', headers: { Origin: secondary }, body: '{}' })).status, 404);
  assert.equal(h.one.state.calls.length + h.two.state.calls.length, 0);
});

test('unknown forwarded writes remain uncertain and only original request receipt GET settles them', async t => {
  const h = await gateway(t), requestId = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
  const unknown = await h.request(`/api/tasks/${task}/messages`, { method: 'POST', headers: { Origin: secondary, 'Content-Type': 'application/json', 'X-Navigator-Token': 'synthetic-csrf' }, body: JSON.stringify({ requestId, text: 'synthetic' }) });
  assert.equal(unknown.status, 503); assert.equal(JSON.parse(unknown.bytes).code, 'relay_unavailable');
  const receipt = await h.request(`/api/tasks/${task}/requests/${requestId}`); assert.equal(JSON.parse(receipt.bytes).status, 'accepted'); assert.equal(h.one.state.writes, 1);
});

test('progressive video/Range reads are not buffered and leaving the reader cancels the upstream stream', async t => {
  const h = await gateway(t);
  await new Promise((done, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: h.relay.server.address().port, path: `/api/tasks/${task}/files/${file}?video=1`,
      headers: { Host: 'pocket.example.com', 'X-Forwarded-Proto': 'https', Range: 'bytes=0-999' } }, res => {
      assert.equal(res.statusCode, 206); assert.equal(res.headers['content-range'], 'bytes 0-999/1000');
      res.once('data', b => { assert.equal(b.length, 64); res.destroy(); done(); });
    }); req.on('error', reject);
  });
  await new Promise(resolve => setTimeout(resolve, 60)); assert.equal(h.one.state.canceled, 1); assert.equal(h.one.state.calls[0].headers.range, 'bytes=0-999');
});

test('a client leaving after a complete forwarded write does not abort or replay its upstream operation', async t => {
  const h = await gateway(t);
  await new Promise(done => {
    const req = http.request({ hostname: '127.0.0.1', port: h.relay.server.address().port, path: '/api/delayed-write', method: 'POST',
      headers: { Host: 'pocket.example.com', 'X-Forwarded-Proto': 'https', Origin: secondary, 'Content-Type': 'application/json' } });
    req.on('error', () => {}); req.end('{}'); setTimeout(() => { req.destroy(); done(); }, 35);
  });
  await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(h.one.state.writes, 1); assert.equal(h.one.state.delayedFinished, 1);
});

test('absolute response deadlines fail unresolved headers but video playback remains progressive after headers', async t => {
  const h = await gateway(t, { deadlineMs: () => 40 });
  const timed = await h.request('/api/never-headers'); assert.equal(timed.status, 503); assert.equal(JSON.parse(timed.bytes).code, 'relay_unavailable');
  await new Promise((done, reject) => {
    let chunks = 0;
    const req = http.get({ hostname: '127.0.0.1', port: h.relay.server.address().port, path: `/api/tasks/${task}/files/${file}?video=1`,
      headers: { Host: 'pocket.example.com', 'X-Forwarded-Proto': 'https' } }, res => {
      res.on('data', () => { if (++chunks === 5) { res.destroy(); done(); } }); res.on('error', reject);
    }); req.on('error', reject);
  });
});

test('unsafe additional origins and legacy credential floors are validated without changing public profile schema', () => {
  for (const aliases of [null, 'https://pocket.example.com', Array(9).fill(secondary), ['http://pocket.example.com'], ['https://pocket.example.com/path'], ['https://user:secret@pocket.example.com'], ['https://pocket.example.com?x=1'], ['https://*.example.com']])
    assert.throws(() => normalizeDeploymentConfig({ schemaVersion: 1, additionalPublicOrigins: aliases }), /Invalid Pocket deployment/);
  assert.throws(() => normalizeDeploymentConfig({ schemaVersion: 1, additionalPublicOrigins: [secondary], minimumPassphraseLength: 4 }), /Invalid/);
  assert.deepEqual(normalizeDeploymentConfig().additionalPublicOrigins, []);
});

test('a rejected video identity or error stream is canceled instead of being drained indefinitely', async t => {
  const h = await gateway(t);
  for (const query of ['wrong=1', 'failed=1']) {
    const result = await h.request(`/api/tasks/${task}/files/${file}?video=1&${query}`);
    assert.equal(result.status, 503);
  }
  await new Promise(resolve => setTimeout(resolve, 60)); assert.equal(h.one.state.canceled, 2);
});

test('only public static build files are served with exact cache/security and isolated preview policy', async t => {
  const h = await gateway(t);
  for (const path of ['/_worker.js', '/_routes.json', '/_headers', '/private.json', '/assets/private.json', '/%2e%2e/private.json']) {
    const response = await h.request(path); assert.ok([400, 404].includes(response.status)); assert.equal(response.bytes.includes(Buffer.from('PRIVATE')), false);
  }
  symlinkSync(join(h.dist, 'index.html'), join(h.dist, 'assets/link-AbCdEf12.js')); assert.equal((await h.request('/assets/link-AbCdEf12.js')).status, 404);
  const js = await h.request('/assets/app-AbCdEf12.js'); assert.equal(js.headers['cache-control'], 'public, max-age=31536000, immutable'); assert.equal(js.headers['x-content-type-options'], 'nosniff');
  assert.equal((await h.request('/assets/app-AbCdEf12.js?v=1')).headers['cache-control'], 'no-store');
  assert.equal((await h.request('/pocket-version.json')).headers['cache-control'], 'no-store');
  const mjs = await h.request('/assets/pdf.worker.min-AbCdEf12.mjs'); assert.equal(mjs.status, 200); assert.match(mjs.headers['content-type'], /javascript/); assert.equal(mjs.headers['cache-control'], 'no-store');
  const profile = (await h.request('/client-config.js')).bytes.toString(); assert.match(profile, /pocket.example.com/); assert.doesNotMatch(profile, /127\.0\.0\.1|upstreams/);
  assert.match((await h.request('/html-preview-shell')).headers['content-security-policy'], /sandbox allow-scripts/);
  assert.equal((await h.request('/sw.js')).headers['service-worker-allowed'], '/');
});

test('aliases-only deployment keeps legacy transport and enforces each HTTPS origin and port without changing primary/client', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pocket-alias-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const deploymentConfig = { schemaVersion: 1, machineId: 'one', additionalPublicOrigins: [secondary, secondary, 'https://extra.example.com:8443'], allowedHosts: ['threads.local'] };
  const normalized = normalizeDeploymentConfig(deploymentConfig); assert.equal(normalized.publicOrigin, null); assert.equal(normalized.minimumPassphraseLength, 12); assert.equal(normalized.additionalPublicOrigins.length, 2); assert.ok(Object.isFrozen(normalized.additionalPublicOrigins));
  writeFileSync(join(directory, 'connection.json'), JSON.stringify({ publicOrigin: 'https://fixture.trycloudflare.com', connected: true }));
  const app = makeApp({ dataDir: directory, codexHome: directory, deploymentConfig, readSource: () => ({ threads: [], projects: [], sourceInfo: {} }) }); app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(() => { app.server.closeAllConnections(); return new Promise(done => app.server.close(done)); });
  const request = headers => new Promise((done, reject) => { const r = http.get({ hostname: '127.0.0.1', port: app.server.address().port, path: '/api/health', headers }, res => { res.resume(); res.on('end', () => done(res.statusCode)); }); r.on('error', reject); });
  assert.equal(await request({ Host: 'pocket.example.com', 'X-Forwarded-Proto': 'https' }), 200); assert.equal(await request({ Host: 'pocket.example.com', 'X-Forwarded-Proto': 'http' }), 403); assert.equal(await request({ Host: 'pocket.example.com:8443', 'X-Forwarded-Proto': 'https' }), 403);
  assert.equal(await request({ Host: 'extra.example.com:8443', 'X-Forwarded-Proto': 'https' }), 200); assert.equal(await request({ Host: 'extra.example.com', 'X-Forwarded-Proto': 'https' }), 403);
  assert.equal(await request({ Host: 'pocket.example.com', 'X-Forwarded-Proto': 'https', Origin: primary }), 403);
  assert.equal(await request({ Host: 'fixture.trycloudflare.com', 'X-Forwarded-Proto': 'https' }), 200);
  const configPath = join(directory, 'config.json'), source = join(directory, 'codex'); mkdirSync(source);
  setupPocket({ path: configPath, dataDir: join(directory, 'data'), codexHome: source, publicOrigin: primary, additionalPublicOrigins: [secondary] });
  const value = readPocketConfig(configPath).value; assert.equal(value.client.publicOrigin, primary); assert.deepEqual(value.deployment.additionalPublicOrigins, [secondary]);
});

test('actual Mac fixture aliases preserve sessions and reject cross-entry POST/forwarded local bearer', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pocket-mac-gateway-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mac = makeApp({ dataDir: directory, codexHome: directory, machineId: 'one',
    deploymentConfig: { schemaVersion: 1, publicOrigin: primary, additionalPublicOrigins: [secondary], machineId: 'one' },
    readSource: () => ({ threads: [], projects: [], sourceInfo: {} }) });
  mac.server.listen(0, '127.0.0.1'); await once(mac.server, 'listening');
  t.after(() => { mac.server.closeAllConnections(); return new Promise(done => mac.server.close(done)); });
  const dist = publicBuild(t), relay = makeRelay({ schemaVersion: 1, port: 4398, dist,
    client: { schemaVersion: 1, defaultMachine: 'one', machines: [{ id: 'one', label: 'One' }], publicOrigin: secondary },
    upstreams: { one: 'http://127.0.0.1:' + mac.server.address().port } });
  relay.server.listen(0, '127.0.0.1'); await once(relay.server, 'listening'); t.after(() => { relay.server.closeAllConnections(); relay.stop(); });
  const request = (port, path, method = 'GET', extra = {}, body) => new Promise((done, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: { Host: 'pocket.example.com', 'X-Forwarded-Proto': 'https', ...extra } }, res => {
      let text = ''; res.on('data', b => text += b); res.on('end', () => done({ status: res.statusCode, headers: res.headers, data: JSON.parse(text) }));
    }); req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const proxyPort = relay.server.address().port, localPort = mac.server.address().port;
  assert.equal((await request(proxyPort, '/api/auth/status', 'GET', { Authorization: 'Bearer ' + mac.auth.localToken })).data.authenticated, false);
  const passphrase = readFileSync(mac.auth.passphrasePath, 'utf8').trim();
  const login = await request(proxyPort, '/api/auth/login', 'POST', { Origin: secondary, 'Content-Type': 'application/json' }, { passphrase });
  assert.equal(login.status, 200); assert.match(login.headers['set-cookie'][0], /Secure/);
  const Cookie = login.headers['set-cookie'][0].split(';')[0];
  const catalog = await request(proxyPort, '/api/catalog', 'GET', { Cookie }); assert.equal(catalog.status, 200);
  assert.equal((await request(proxyPort, '/api/sync', 'POST', { Cookie, Origin: secondary, 'Content-Type': 'application/json', 'X-Navigator-Token': catalog.data.csrfToken }, {})).status, 200);
  assert.equal((await request(localPort, '/api/auth/login', 'POST', { Origin: primary, 'Content-Type': 'application/json' }, { passphrase })).status, 403);
  assert.equal((await request(localPort, '/api/auth/login', 'POST', { Host: 'primary.example.com', Origin: secondary, 'Content-Type': 'application/json' }, { passphrase })).status, 403);
  assert.equal((await request(proxyPort, '/api/sync', 'POST', { Cookie, Origin: primary, 'X-Navigator-Token': catalog.data.csrfToken }, {})).status, 403);
});

test('Cloudflare and Node wrappers share exact routing/cookie contracts over real synthetic HTTP Macs', async t => {
  const h = await gateway(t), cf = (await import('data:text/javascript;base64,' + Buffer.from(buildWorkerSource(h.config.client)).toString('base64'))).default;
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const source = new URL(address), targetMac = source.hostname.startsWith('two.') ? h.two : h.one;
    return new Promise((done, reject) => {
      const target = new URL(source.pathname + source.search, targetMac.origin);
      const req = http.request(target, { method: options.method, headers: Object.fromEntries(options.headers) }, res => {
        const chunks = []; res.on('data', b => chunks.push(b)); res.on('end', () => {
          const headers = new Headers(); for (const [name, value] of Object.entries(res.headers)) if (Array.isArray(value)) for (const item of value) headers.append(name, item); else if (value !== undefined) headers.set(name, value);
          done(new Response(Buffer.concat(chunks), { status: res.statusCode, headers }));
        });
      }); req.on('error', reject); req.end();
    });
  });
  const env = { NAVIGATOR_CONNECTION: { get: async key => ({ connected: true, machineId: key === 'origin' ? 'one' : 'two', publicOrigin: key === 'origin' ? 'https://one.trycloudflare.com' : 'https://two.trycloudflare.com' }) }, NAVIGATOR_MACHINE_KEYS: JSON.stringify({ two: 'a'.repeat(64) }) };
  const cfResponse = await cf.fetch(new Request(secondary + '/api/machines/two/catalog', { headers: { Cookie: 'navigator_session=one; navigator_session_two=two', 'If-None-Match': '"v"' } }), env);
  assert.equal(cfResponse.status, 200); assert.equal(cfResponse.headers.get('X-Pocket-Machine'), 'two'); assert.equal(cfResponse.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(Buffer.from(await cfResponse.arrayBuffer()), h.two.gzip); assert.equal(h.two.state.calls.at(-1).headers.cookie, 'navigator_session=two'); assert.equal(h.two.state.calls.at(-1).headers['if-none-match'], '"v"');
  const nodeResponse = await h.request('/api/machines/two/catalog', { headers: { Cookie: 'navigator_session=one; navigator_session_two=two', 'If-None-Match': '"v"' } });
  assert.equal(nodeResponse.status, 200); assert.deepEqual(nodeResponse.bytes, h.two.gzip); assert.equal(nodeResponse.headers['x-pocket-machine'], 'two');
});

test('a dependency-free gateway package validates without exposing Pages Worker artifacts or loading native code', t => {
  const dist = publicBuild(t), directory = mkdtempSync(join(tmpdir(), 'pocket-package-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const out = join(directory, 'gateway');
  assert.throws(() => packageRelay({ directory: out, dist }), /private or unsupported/);
  assert.equal(existsSync(out), false, 'A rejected private fixture cannot leave a usable partial package');
  unlinkSync(join(dist, 'private.json'));
  mkdirSync(join(dist, 'icons'));
  for (const path of ['.env', 'access.json', 'private.key', 'data.sqlite', 'service.log', 'assets/private.js', 'private-notices.txt', 'icons/private.svg']) {
    writeFileSync(join(dist, path), 'PRIVATE_CONFIG');
    assert.throws(() => packageRelay({ directory: out, dist }), /private or unsupported/); assert.equal(existsSync(out), false); unlinkSync(join(dist, path));
  }
  writeFileSync(join(dist, 'client-config.js'), 'globalThis.POCKET_CLIENT_CONFIG = {"schemaVersion":1,"defaultMachine":"local","machines":[{"id":"local","label":"My Mac"}],"publicOrigin":null,"localToken":"PRIVATE_CONFIG"};\n');
  assert.throws(() => packageRelay({ directory: out, dist }), /Invalid Pocket client/); assert.equal(existsSync(out), false); unlinkSync(join(dist, 'client-config.js'));
  packageRelay({ directory: out, dist });
  const privateConfig = join(directory, 'private.json'); writeFileSync(privateConfig, JSON.stringify({ schemaVersion: 1, port: 4398, dist: join(out, 'public'),
    client: { schemaVersion: 1, defaultMachine: 'one', machines: [{ id: 'one', label: 'One' }], publicOrigin: secondary }, upstreams: { one: 'http://127.0.0.1:24001' } }));
  const report = JSON.parse(execFileSync(process.execPath, [join(out, 'bin/pocket-relay.mjs'), 'validate', '--config', privateConfig], { encoding: 'utf8' }));
  assert.equal(report.ok, true); assert.equal(report.nativeExecutor, false);
  assert.throws(() => readFileSync(join(out, 'public/_worker.js')), /ENOENT/); assert.throws(() => readFileSync(join(out, 'public/_routes.json')), /ENOENT/);
  const archive = join(directory, 'gateway.tar.gz'), archived = archiveRelayPackage(out, archive);
  assert.equal(archived.appleDoubleMembers, 0);
  assert.deepEqual(archived.paxKeys, []); assert.equal(archived.extendedAttributesIncluded, false);
  const members = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
  assert.doesNotMatch(members, /(?:^|\/)\._|__MACOSX/m);
  assert.doesNotMatch(members, /private\.json|access\.json|\.env|private\.key|data\.sqlite|service\.log/);
  const manifestPath = join(out, 'public/pocket-version.json'), savedManifest = readFileSync(manifestPath);
  unlinkSync(manifestPath); writeFileSync(join(out, 'private.key'), 'PRIVATE_CONFIG');
  assert.throws(() => archiveRelayPackage(out, join(directory, 'missing-manifest.tar.gz')), /ENOENT/);
  assert.equal(existsSync(join(directory, 'missing-manifest.tar.gz')), false);
  unlinkSync(join(out, 'private.key')); writeFileSync(manifestPath, savedManifest);
  writeFileSync(join(out, '._unwanted'), 'synthetic metadata');
  assert.throws(() => archiveRelayPackage(out, join(directory, 'bad.tar.gz')), /unsupported metadata/);
});

test('relay hot-reloads symlinked public build via reload() and SIGHUP while keeping old build on broken target', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pocket-relay-reload-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const makeDist = (name, idChar, assetName) => {
    const dir = join(root, name);
    mkdirSync(join(dir, 'assets'), { recursive: true });
    const id = idChar.repeat(64);
    writeFileSync(join(dir, 'index.html'), `<meta name="pocket-build" content="${id}"><h1>${name}</h1>`);
    writeFileSync(join(dir, 'pocket-version.json'), JSON.stringify({ id, assets: [`/assets/${assetName}`] }));
    writeFileSync(join(dir, '_headers'), readFileSync(new URL('../public/_headers', import.meta.url)));
    writeFileSync(join(dir, 'assets', assetName), `export const build="${name}";`);
    return { dir, id };
  };
  const v1 = makeDist('v1', 'a', 'app-11111111.js');
  const v2 = makeDist('v2', 'b', 'app-22222222.js');
  const broken = join(root, 'broken');
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, 'index.html'), '<h1>missing manifest</h1>');
  const currentLink = join(root, 'current');
  symlinkSync(v1.dir, currentLink);
  const configFile = join(root, 'relay.json');
  const portProbe = http.createServer();
  portProbe.listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const freePort = portProbe.address().port;
  await new Promise(done => portProbe.close(done));
  writeFileSync(configFile, JSON.stringify({
    schemaVersion: 1,
    port: freePort,
    dist: currentLink,
    client: { schemaVersion: 1, defaultMachine: 'one', machines: [{ id: 'one', label: 'One' }], publicOrigin: secondary },
    upstreams: { one: 'http://127.0.0.1:24001' },
  }));

  const child = spawn(process.execPath, [new URL('../bin/pocket-relay.mjs', import.meta.url).pathname, 'start', '--config', configFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let stdoutBuf = '', stderrBuf = '';
  child.stdout.on('data', chunk => { stdoutBuf += chunk; });
  child.stderr.on('data', chunk => { stderrBuf += chunk; });

  const waitForLine = (getBuf, pattern) => new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const poll = () => {
      if (pattern.test(getBuf())) return resolve();
      if (Date.now() > deadline) return reject(new Error(`Timeout waiting for ${pattern}: stdout=${stdoutBuf} stderr=${stderrBuf}`));
      setTimeout(poll, 25);
    };
    poll();
  });
  await waitForLine(() => stdoutBuf, new RegExp(v1.id));

  const fetchJson = path => new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: freePort, path, headers: { Host: 'pocket.example.com', 'X-Forwarded-Proto': 'https' } }, res => {
      let data = ''; res.on('data', b => { data += b; }); res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    req.on('error', reject);
  });

  assert.equal(JSON.parse((await fetchJson('/pocket-version.json')).data).id, v1.id);

  // Switch symlink to v2 and send SIGHUP for zero-downtime static reload
  const { renameSync } = await import('node:fs');
  const swap1 = join(root, '.swap-v2');
  symlinkSync(v2.dir, swap1);
  renameSync(swap1, currentLink);
  child.kill('SIGHUP');
  await waitForLine(() => stdoutBuf, new RegExp(`"reloaded":true.*"buildId":"${v2.id}"`));
  assert.equal(JSON.parse((await fetchJson('/pocket-version.json')).data).id, v2.id);
  assert.equal((await fetchJson('/assets/app-22222222.js')).status, 200);

  // Point symlink at broken build and send SIGHUP: server stays alive serving v2
  const swapBroken = join(root, '.swap-broken');
  symlinkSync(broken, swapBroken);
  renameSync(swapBroken, currentLink);
  child.kill('SIGHUP');
  await waitForLine(() => stderrBuf, /"reloaded":false/);
  assert.equal(JSON.parse((await fetchJson('/pocket-version.json')).data).id, v2.id);
});
