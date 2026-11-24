import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, chmodSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { CoreRpc, existingCoreSocket } from '../server/core-rpc.mjs';
import { CoreAttempts } from '../server/core-attempts.mjs';
import { DatabaseSync } from 'node:sqlite';

async function metadata(t, { mode = 'normal' } = {}) {
  const home = realpathSync(mkdtempSync('/tmp/pocket-core-ws-')), path = join(home, 'control.sock');
  const server = http.createServer(), ws = new WebSocketServer({ server, perMessageDeflate: false });
  const calls = [];
  ws.on('connection', (client, req) => {
    assert.equal(req.url, '/rpc');
    client.on('message', raw => {
      const message = JSON.parse(raw.toString()); calls.push(message);
      if (message.method === 'initialized') return;
      if (mode === 'timeout' && message.method !== 'initialize') return;
      if (mode === 'collision' && message.method !== 'initialize') {
        client.send(JSON.stringify({ id: message.id, method: 'item/commandExecution/requestApproval', params: { private: 'fixture-only' } }));
      }
      if (mode === 'binary' && message.method !== 'initialize') { client.send(Buffer.from('{}')); return; }
      const result = message.method === 'initialize' ? { codexHome: home, userAgent: 'fixture-official-version', platformFamily: 'unix', platformOs: 'macos' }
        : { data: [], nextCursor: null };
      client.send(JSON.stringify({ id: message.id, result }));
    });
  });
  server.listen(path); await once(server, 'listening'); chmodSync(path, 0o600);
  const rpc = new CoreRpc(path, { timeoutMs: 200 });
  t.after(async () => {
    rpc.close(); for (const client of ws.clients) client.terminate();
    await new Promise(done => ws.close(done)); await new Promise(done => server.close(done)); rmSync(home, { recursive: true, force: true });
  });
  return { rpc, path, home, calls };
}

test('mature WebSocket over owned UNIX only negotiates and reads the existing metadata fixture', async t => {
  const h = await metadata(t); const initialized = await h.rpc.initialize();
  assert.equal(initialized.codexHome, h.home); assert.equal(h.rpc.socketIdentity, existingCoreSocket(h.path));
  assert.deepEqual(await h.rpc.request('thread/loaded/list', {}), { data: [], nextCursor: null });
  assert.deepEqual(h.calls.map(c => c.method), ['initialize', 'initialized', 'thread/loaded/list']);
  await assert.rejects(h.rpc.request('thread/resume', {}), /core_method_unsupported/);
});

test('missing, shared-permission and symlink sockets are refused without creating a listener', async t => {
  const h = await metadata(t);
  assert.throws(() => existingCoreSocket(join(h.home, 'missing.sock')));
  chmodSync(h.path, 0o660); assert.throws(() => existingCoreSocket(h.path), /core_socket_unverified/);
  chmodSync(h.path, 0o600); const alias = join(h.home, 'alias.sock'); symlinkSync(h.path, alias);
  assert.throws(() => existingCoreSocket(alias), /core_socket_unverified/);
  assert.equal(h.calls.length, 0);
});

test('timeouts and binary frames never masquerade as metadata replies', async t => {
  for (const mode of ['timeout', 'binary']) {
    const h = await metadata(t, { mode }); await h.rpc.initialize();
    await assert.rejects(h.rpc.request('thread/loaded/list', {}), /core_timeout|core_protocol_error|core_server_request_unsupported/);
  }
});

test('a colliding server approval request is observed without losing the real response or sending a decision', async t => {
  const h = await metadata(t, { mode: 'collision' }); await h.rpc.initialize();
  assert.deepEqual(await h.rpc.request('thread/loaded/list', {}), { data: [], nextCursor: null });
  assert.equal(h.rpc.serverRequests.size, 1);
  assert.equal([...h.rpc.serverRequests.values()][0].method, 'item/commandExecution/requestApproval');
  assert.deepEqual(h.calls.map(c => c.method), ['initialize', 'initialized', 'thread/loaded/list']);
});

test('Pocket durable claims survive adapter reconstruction and reject payload or thread collisions', () => {
  const database = new DatabaseSync(':memory:');
  try {
    const one = new CoreAttempts(database), identity = { threadId: 'original', fingerprint: 'exact-query-hash' };
    assert.equal(one.claim('original-request-id', identity), true);
    const two = new CoreAttempts(database); assert.equal(two.claim('original-request-id', identity), false);
    assert.throws(() => two.claim('original-request-id', { ...identity, fingerprint: 'changed' }), /request_identity_mismatch/);
    two.accepted('original-request-id', 'original-turn'); two.accepted('original-request-id', 'late-other-turn');
    assert.equal(one.lookup('original-request-id').turnId, 'original-turn');
  } finally { database.close(); }
});

test('unknown transport claims remain after closing and reopening the Pocket database on disk', () => {
  const folder = realpathSync(mkdtempSync('/tmp/pocket-core-receipts-')), path = join(folder, 'pocket.sqlite');
  let database = new DatabaseSync(path);
  try {
    const identity = { threadId: 'original', fingerprint: 'original-query-hash' };
    assert.equal(new CoreAttempts(database).claim('original-request-id', identity), true);
    database.close(); database = new DatabaseSync(path);
    const restored = new CoreAttempts(database); assert.equal(restored.claim('original-request-id', identity), false);
    assert.equal(restored.lookup('original-request-id').turnId, null);
    assert.throws(() => restored.claim('original-request-id', { ...identity, threadId: 'other' }), /request_identity_mismatch/);
  } finally { database.close(); rmSync(folder, { recursive: true, force: true }); }
});
