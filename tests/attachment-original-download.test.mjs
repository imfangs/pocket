import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { NavigatorStore } from '../server/store.mjs';
import { Attachments } from '../server/attachments.mjs';
import { makeApp } from '../server/index.mjs';

const thread = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', other = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
const uploadId = 'bbbbbbbb-bbbb-7bbb-8bbb-000000000001';
const secondId = 'bbbbbbbb-bbbb-7bbb-8bbb-000000000002';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// Stored-format fixtures test the download byte contract without running a
// converter, native task or a real upload. Upload/decode tests remain separate.
const source = Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.from('ftypheic'), Buffer.alloc(20, 1)]);
const canonical = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1]);
const preview = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6SAAAAABJRU5ErkJggg==', 'base64');
const sourceCatalog = () => ({ threads: [thread, other].map(id => ({ id, title: 'Synthetic image download', cwd: '/fixture', archived: false })), projects: [], sourceInfo: {} });
function storedPair(store, attachments, { id = uploadId, legacy = false, name = '手机照片.heic' } = {}) {
  const directory = join(attachments.root, id); mkdirSync(directory, { mode: 0o700 });
  const data = { id, threadId: thread, name, size: canonical.length, mime: 'image/jpeg', kind: 'image',
    sha256: hash(canonical), path: join(directory, 'canonical.jpg'),
    preview: { path: join(directory, 'thumbnail.png'), mime: 'image/png', size: preview.length, sha256: hash(preview) },
    ...(!legacy ? { sourcePath: join(directory, 'original.heic'), sourceSize: source.length, sourceSha256: hash(source) } : {}) };
  writeFileSync(data.path, canonical); writeFileSync(data.preview.path, preview); writeFileSync(join(directory, 'original.heic'), source);
  store.db.prepare('INSERT INTO attachments(id,thread_id,data,stored_bytes,created_at) VALUES(?,?,?,?,?)').run(id, thread, JSON.stringify(data), canonical.length + source.length + preview.length, 1);
  return data;
}
function update(store, data) { store.db.prepare('UPDATE attachments SET data=? WHERE id=?').run(JSON.stringify(data), data.id); }
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pocket-original-image-'));
  const store = new NavigatorStore(directory); store.sync(sourceCatalog()); const attachments = new Attachments(store);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { directory, store, attachments };
}

test('original attachment download returns exact HEIC source while canonical and preview remain unchanged', async t => {
  const f = fixture(t), data = storedPair(f.store, f.attachments), before = f.store.db.prepare('SELECT data FROM attachments WHERE id=?').get(uploadId).data;
  const result = await f.attachments.readOriginal(thread, uploadId);
  assert.deepEqual(result.bytes, source); assert.equal(result.mime, 'image/heic'); assert.equal(result.name, '手机照片.heic');
  assert.equal(result.sha256, data.sourceSha256); assert.equal(result.size, source.length); assert.equal(result.originalAvailable, true);
  assert.deepEqual((await f.attachments.read(thread, uploadId)).bytes, canonical);
  assert.deepEqual((await f.attachments.read(thread, uploadId, true)).bytes, preview);
  assert.equal(f.store.db.prepare('SELECT data FROM attachments WHERE id=?').get(uploadId).data, before);
  assert.equal(Object.hasOwn(result, 'path'), false); assert.equal(Object.hasOwn(result, 'sourcePath'), false);
});

test('legacy source-less download accurately names and identifies the retained canonical bytes', async t => {
  const f = fixture(t); storedPair(f.store, f.attachments, { legacy: true });
  const paths = [], read = f.attachments.readFile.bind(f.attachments); f.attachments.readFile = async path => { paths.push(path); return read(path); };
  const result = await f.attachments.readOriginal(thread, uploadId);
  assert.deepEqual(result.bytes, canonical); assert.equal(result.name, '手机照片.jpg'); assert.equal(result.mime, 'image/jpeg');
  assert.equal(result.originalAvailable, false); assert.equal(result.sha256, hash(canonical)); assert.equal(result.size, canonical.length);
  assert.deepEqual(paths, [join(f.attachments.root, uploadId, 'canonical.jpg')]);
});

test('original source ownership, symlinks, changed bytes and missing originals fail without a canonical fallback', async t => {
  const f = fixture(t), data = storedPair(f.store, f.attachments), otherUpload = storedPair(f.store, f.attachments, { id: secondId });
  await assert.rejects(f.attachments.readOriginal(other, uploadId), error => error.status === 404);
  update(f.store, { ...data, sourcePath: otherUpload.sourcePath });
  await assert.rejects(f.attachments.readOriginal(thread, uploadId), error => error.status === 403);
  update(f.store, data); rmSync(data.sourcePath); symlinkSync(otherUpload.sourcePath, data.sourcePath);
  await assert.rejects(f.attachments.readOriginal(thread, uploadId), error => error.status === 403);
  rmSync(data.sourcePath); writeFileSync(data.sourcePath, Buffer.alloc(source.length, 2));
  await assert.rejects(f.attachments.readOriginal(thread, uploadId), error => error.status === 409);
  rmSync(data.sourcePath);
  await assert.rejects(f.attachments.readOriginal(thread, uploadId), error => error.status === 404);
  assert.deepEqual((await f.attachments.read(thread, uploadId)).bytes, canonical);
});

test('original download filenames never include directories or header-control characters', async t => {
  const f = fixture(t); storedPair(f.store, f.attachments, { name: '../bad\r\nimage.heic' });
  const result = await f.attachments.readOriginal(thread, uploadId);
  assert.equal(result.name, 'attachment.heic'); assert.deepEqual(result.bytes, source);
});

test('original attachment HTTP download keeps authentication, origin, thread and strict variant checks', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pocket-original-http-'));
  const app = makeApp({ dataDir: directory, codexHome: directory, readSource: sourceCatalog });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => app.server.close(resolve)); rmSync(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`, auth = { Authorization: `Bearer ${app.auth.localToken}` };
  const attachments = new Attachments(app.store);
  storedPair(app.store, attachments);
  const path = `/api/tasks/${thread}/attachments/${uploadId}`, original = path + '?original=1';
  assert.equal((await fetch(base + original)).status, 401);
  assert.equal((await fetch(base + original, { headers: { ...auth, Origin: 'https://other.example' } })).status, 403);
  assert.equal((await fetch(base + original.replace(thread, other), { headers: auth })).status, 404);
  for (const query of ['?original=0', '?original=1&original=1', '?original=1&preview=1', '?original=1&path=/private/secret'])
    assert.equal((await fetch(base + path + query, { headers: auth })).status, 400);
  const response = await fetch(base + original, { headers: auth });
  assert.equal(response.status, 200); assert.equal(response.headers.get('Content-Type'), 'image/heic');
  assert.equal(response.headers.get('Content-Length'), String(source.length));
  assert.equal(response.headers.get('Content-Disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('手机照片.heic')}`);
  assert.equal(response.headers.get('X-Pocket-File-Sha256'), hash(source)); assert.equal(response.headers.get('X-Pocket-Original-Available'), '1');
  assert.equal(response.headers.get('Cache-Control'), 'no-store'); assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(response.headers.get('Cross-Origin-Resource-Policy'), 'same-origin'); assert.match(response.headers.get('Content-Security-Policy'), /sandbox/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), source);
  const regular = await fetch(base + path, { headers: auth }); assert.equal(regular.headers.get('Content-Type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await regular.arrayBuffer()), canonical);
  const thumbnail = await fetch(base + path + '?preview=1', { headers: auth }); assert.equal(thumbnail.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(Buffer.from(await thumbnail.arrayBuffer()), preview);
  const legacy = storedPair(app.store, attachments, { id: secondId, legacy: true });
  const fallback = await fetch(base + `/api/tasks/${thread}/attachments/${secondId}?original=1`, { headers: auth });
  assert.equal(fallback.status, 200); assert.equal(fallback.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(fallback.headers.get('Content-Disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('手机照片.jpg')}`);
  assert.equal(fallback.headers.get('X-Pocket-Original-Available'), '0'); assert.equal(fallback.headers.get('X-Pocket-File-Sha256'), legacy.sha256);
  assert.deepEqual(Buffer.from(await fallback.arrayBuffer()), canonical);
});
