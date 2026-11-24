import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWorkerSource, preparePages, readPublicBuildAssetPolicy } from '../bin/prepare-pages.mjs';
import { htmlPreviewShellPath, htmlPreviewShellAlias } from '../shared/html-runtime-policy.mjs';

const js = '/assets/entry-AbCdEf12.js', css = '/assets/styles-1234Ab_c.css';
const policy = { paths: [js, css], headers: {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
} };
const worker = (await import('data:text/javascript;base64,' + Buffer.from(buildWorkerSource(undefined, policy)).toString('base64'))).default;
const origin = 'https://fixture.pages.dev';
const immutable = 'public, max-age=31536000, immutable';

function build(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pocket-public-build-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'assets'));
  for (const path of [js, css]) writeFileSync(join(directory, path.slice(1)), 'synthetic public build');
  const manifest = { id: 'a'.repeat(64), assets: [js, css] };
  writeFileSync(join(directory, 'pocket-version.json'), JSON.stringify(manifest));
  writeFileSync(join(directory, 'index.html'), '<meta name="pocket-build" content="' + manifest.id + '">');
  const headers = Object.entries(policy.headers).map(([name, value]) => '  ' + name + ': ' + value).join('\n');
  writeFileSync(join(directory, '_headers'), '/*\n' + headers + '\n');
  return { directory, manifest };
}

test('preparation validates real manifest files and emits only the exact public paths beside original routes', t => {
  const f = build(t);
  assert.deepEqual(readPublicBuildAssetPolicy(f.directory), policy);
  preparePages({ directory: f.directory });
  const routes = JSON.parse(readFileSync(join(f.directory, '_routes.json')));
  assert.deepEqual(routes, { version: 1, include: ['/api/*', htmlPreviewShellPath, htmlPreviewShellAlias, js, css], exclude: [] });
  assert.equal(routes.include.includes('/assets/*'), false);
  const source = readFileSync(join(f.directory, '_worker.js'), 'utf8');
  assert.ok(source.includes(JSON.stringify(policy)));
  assert.doesNotMatch(source, /^import /m, 'Prepared Worker remains standalone');
});

test('preparation fails before writing when manifest paths, identity or file ownership are invalid', t => {
  const f = build(t), manifest = join(f.directory, 'pocket-version.json');
  for (const patch of [{ id: 'bad' }, { assets: [] }, { assets: [js, js] }, { assets: ['/assets/plain.js'] },
    { assets: [js + '?v=1'] }, { assets: ['/assets/%65ntry-AbCdEf12.js'] }, { assets: ['/assets/../entry-AbCdEf12.js'] },
    { assets: Array.from({ length: 33 }, (_, i) => `/assets/entry${i}-AbCdEf12.js`) }]) {
    writeFileSync(manifest, JSON.stringify({ ...f.manifest, ...patch }));
    assert.throws(() => preparePages({ directory: f.directory }), /Invalid public build asset manifest/);
    assert.equal(existsSync(join(f.directory, '_worker.js')), false);
  }
  writeFileSync(manifest, JSON.stringify({ ...f.manifest, assets: ['/assets/missing-AbCdEf12.js'] }));
  assert.throws(() => preparePages({ directory: f.directory }), /ENOENT/);
  symlinkSync(join(f.directory, js.slice(1)), join(f.directory, 'assets/link-AbCdEf12.js'));
  writeFileSync(manifest, JSON.stringify({ ...f.manifest, assets: ['/assets/link-AbCdEf12.js'] }));
  assert.throws(() => preparePages({ directory: f.directory }), /regular file/);
});

test('the Worker security policy must be present, unique and cannot silently omit matching path overrides', t => {
  const f = build(t), file = join(f.directory, '_headers'), original = readFileSync(file, 'utf8');
  for (const source of [original.replace(/  referrer-policy:.*\n/, ''), original + '  Referrer-Policy: same-origin\n',
    original + '/assets/*\n  X-Content-Type-Options: nosniff\n']) {
    writeFileSync(file, source);
    assert.throws(() => preparePages({ directory: f.directory }), /security header|security headers/);
  }
});

test('HTML build identity must uniquely match the public manifest before the Worker is prepared', t => {
  const f = build(t), file = join(f.directory, 'index.html');
  for (const html of ['<h1>No version</h1>', '<meta name="pocket-build" content="' + 'b'.repeat(64) + '">',
    ('<meta name="pocket-build" content="' + f.manifest.id + '">').repeat(2)]) {
    writeFileSync(file, html);
    assert.throws(() => preparePages({ directory: f.directory }), /HTML build identity/);
  }
});

test('a valid hashed file still cannot exceed the Pages 100-character route limit', t => {
  const f = build(t), path = '/assets/' + 'long'.repeat(24) + '-AbCdEf12.js';
  writeFileSync(join(f.directory, path.slice(1)), 'public');
  writeFileSync(join(f.directory, 'pocket-version.json'), JSON.stringify({ ...f.manifest, assets: [path] }));
  assert.throws(() => preparePages({ directory: f.directory }), /Pages budget/);
  assert.equal(existsSync(join(f.directory, '_worker.js')), false);
});

for (const [path, type] of [[js, 'application/javascript; charset=utf-8'], [css, 'text/css']]) {
  for (const method of ['GET', 'HEAD']) test(`${method} ${type} gets one immutable policy, exact security headers and original Vary/ETag`, async () => {
    const request = new Request(origin + path, { method }), reply = await worker.fetch(request, { ASSETS: { fetch: async r => {
      assert.equal(r.redirect, 'manual');
      return new Response('public bytes', { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=0, must-revalidate',
        Vary: 'Accept-Encoding', ETag: '"public-content"', 'X-Extra': 'retained' } });
    } } });
    assert.equal(reply.status, 200); assert.equal(reply.headers.get('cache-control'), immutable);
    assert.equal(reply.headers.get('vary'), 'Accept-Encoding'); assert.equal(reply.headers.get('etag'), '"public-content"');
    assert.equal(reply.headers.get('x-extra'), 'retained');
    for (const [name, value] of Object.entries(policy.headers)) assert.equal(reply.headers.get(name), value);
    assert.equal(await reply.text(), method === 'HEAD' ? '' : 'public bytes');
  });
}

test('old zero-age validators are removed only from the internal eligible request; explicit update probes remain fresh', async () => {
  const request = new Request(origin + js, { method: 'HEAD', cache: 'no-store', headers: {
    'If-None-Match': '"old"', 'If-Modified-Since': 'yesterday', 'Cache-Control': 'no-store', Accept: '*/*',
  } });
  const reply = await worker.fetch(request, { ASSETS: { fetch: async internal => {
    assert.equal(internal.headers.has('if-none-match'), false); assert.equal(internal.headers.has('if-modified-since'), false);
    assert.equal(internal.cache, 'no-store'); assert.equal(internal.headers.get('cache-control'), 'no-store');
    assert.equal(internal.headers.get('accept'), '*/*');
    return new Response('public', { headers: { 'Content-Type': 'text/javascript' } });
  } } });
  assert.equal(reply.status, 200); assert.equal(reply.headers.get('cache-control'), immutable);
  assert.equal(request.headers.get('if-none-match'), '"old"'); assert.equal(request.headers.get('if-modified-since'), 'yesterday');
});

for (const [name, response] of [
  ['HTML fallback', () => new Response('<html>fallback</html>', { headers: { 'Content-Type': 'text/html' } })],
  ['wrong MIME', () => new Response('{}', { headers: { 'Content-Type': 'application/json' } })],
  ['unvalidated 304', () => new Response(null, { status: 304 })],
  ['partial 206', () => new Response('partial', { status: 206, headers: { 'Content-Type': 'text/javascript' } })],
  ['content range', () => new Response('partial', { headers: { 'Content-Type': 'text/javascript', 'Content-Range': 'bytes 0-6/12' } })],
  ['redirect', () => new Response(null, { status: 302, headers: { Location: '/other' } })],
  ['200 location', () => new Response('other', { headers: { 'Content-Type': 'text/javascript', Location: '/other' } })],
  ['followed redirect', () => { const r = new Response('other', { headers: { 'Content-Type': 'text/javascript' } }); Object.defineProperty(r, 'redirected', { value: true }); return r; }],
  ['cookie', () => new Response('private', { headers: { 'Content-Type': 'text/javascript', 'Set-Cookie': 'private=synthetic' } })],
  ['private cache', () => new Response('private', { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'private="content-type", max-age=9' } })],
  ['no-store cache', () => new Response('private', { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' } })],
  ['cookie Vary', () => new Response('private', { headers: { 'Content-Type': 'text/javascript', Vary: 'Accept-Encoding, COOKIE' } })],
  ['authorization Vary', () => new Response('private', { headers: { 'Content-Type': 'text/javascript', Vary: 'Authorization' } })],
  ['wildcard Vary', () => new Response('private', { headers: { 'Content-Type': 'text/javascript', Vary: '*' } })],
]) test(`${name} is never promoted or converted into another status`, async () => {
  const original = response(), reply = await worker.fetch(new Request(origin + js), { ASSETS: { fetch: async () => original } });
  assert.equal(reply.status, original.status); assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
});

for (const options of [{ query: '?v=1' }, { method: 'POST', body: 'synthetic' },
  { headers: { Range: 'bytes=0-8' } }, { headers: { 'If-Range': '"old"' } }]) test(`ineligible request ${JSON.stringify(options)} stays no-store with its conditions untouched`, async () => {
  const { query = '', ...init } = options;
  const request = new Request(origin + js + query, { ...init, headers: { ...init.headers, 'If-None-Match': '"old"' } });
  const reply = await worker.fetch(request, { ASSETS: { fetch: async internal => {
    assert.equal(internal.headers.get('if-none-match'), '"old"');
    return new Response('public', { headers: { 'Content-Type': 'text/javascript' } });
  } } });
  assert.equal(reply.headers.get('cache-control'), 'no-store');
});

test('unlisted and encoded aliases reaching the Worker fail closed without expanding its exact route scope', async () => {
  for (const path of ['/assets/unknown-AbCdEf12.js', '/assets/%65ntry-AbCdEf12.js', '/pdfjs/pdf.worker.mjs', '/', '/client-config.js', '/pocket-version.json', '/sw.js']) {
    const request = new Request(origin + path), reply = await worker.fetch(request, { ASSETS: { fetch: async internal => {
      assert.equal(internal.url, request.url); assert.equal(internal.redirect, 'manual');
      return new Response('unchanged', { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'max-age=0' } });
    } } });
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    assert.equal(reply.headers.get('content-security-policy'), policy.headers['content-security-policy']);
  }
});

test('an unprepared empty-policy Worker keeps its original non-API ASSETS pass-through', async () => {
  const legacy = (await import('data:text/javascript;base64,' + Buffer.from(buildWorkerSource()).toString('base64'))).default;
  const request = new Request(origin + '/pdfjs/pdf.worker.mjs');
  const response = await legacy.fetch(request, { ASSETS: { fetch: async internal => {
    assert.equal(internal, request); return new Response('support', { headers: { 'Cache-Control': 'max-age=0' } });
  } } });
  assert.equal(response.headers.get('cache-control'), 'max-age=0');
});

test('API conditionals keep the original relay protocol and never acquire public caching', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers.get('if-none-match'), '"api-version"');
    return new Response(null, { status: 304, headers: { ETag: '"api-version"', 'X-Pocket-Machine': 'local' } });
  });
  const reply = await worker.fetch(new Request(origin + '/api/catalog', { headers: { 'If-None-Match': '"api-version"' } }),
    { NAVIGATOR_CONNECTION: { get: async () => ({ connected: true, publicOrigin: 'https://synthetic.trycloudflare.com' }) } });
  assert.equal(reply.status, 304); assert.equal(reply.headers.get('cache-control'), 'no-store');
});
