import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { createCoreControl } from '../server/core-control.mjs';

const threadId = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', requestId = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb', turnId = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
const settings = { model: 'fixture-model', modelProvider: 'openai', effort: 'high', cwd: '/synthetic/work', approvalPolicy: 'never',
  approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly' }, activePermissionProfile: null, collaborationMode: null };

async function fixture(t, { drop = false, verified = true } = {}) {
  const home = realpathSync(mkdtempSync('/tmp/pocket-core-control-')), path = join(home, 'control.sock'), calls = [], echoes = [];
  const server = http.createServer(), ws = new WebSocketServer({ server, perMessageDeflate: false });
  const thread = { id: threadId, sessionId: threadId, cwd: settings.cwd, model: settings.model, modelProvider: settings.modelProvider,
    reasoningEffort: settings.effort, status: { type: 'idle' }, ephemeral: false, canAcceptDirectInput: true, parentThreadId: null };
  ws.on('connection', client => client.on('message', raw => {
    const request = JSON.parse(raw.toString()); calls.push(request);
    if (request.method === 'initialized') return;
    let result;
    if (request.method === 'initialize') result = { codexHome: home, userAgent: 'fixture-core', platformFamily: 'unix', platformOs: 'macos' };
    else if (request.method === 'thread/loaded/list') result = { data: [threadId] };
    else if (request.method === 'thread/read') result = { thread };
    else if (request.method === 'thread/turns/list') result = { data: [] };
    else if (request.method === 'thread/items/list') result = { data: echoes };
    else if (request.method === 'turn/start') {
      echoes.push({ turnId, item: { type: 'userMessage', id: requestId, clientId: request.params.clientUserMessageId, content: request.params.input } });
      if (drop) { client.terminate(); return; }
      result = { turn: { id: turnId, status: 'inProgress', items: [] } };
    } else throw Error('Unexpected model/control fixture method');
    client.send(JSON.stringify({ id: request.id, result }));
  }));
  server.listen(path); await once(server, 'listening'); chmodSync(path, 0o600);
  const database = new DatabaseSync(join(home, 'pocket.sqlite')), store = { db: database };
  let providers = 0;
  const bridge = createCoreControl({ store, codexHome: home, config: { transport: 'original-core', originalCore: { socketPath: path } },
    providerFactory: async (_config, rpc) => {
      providers++;
      return {
        verifyOwner: async () => ({ verified, verifiedAt: Date.now(), socketPath: path, socketIdentity: rpc.socketIdentity, rpcEpoch: rpc.epoch,
          peerPid: 42, peerUid: process.getuid(), peerStartedAt: 'fixture-core', appPid: 43, appUid: process.getuid(), appStartedAt: 'fixture-app',
          desktopAttached: true, desktopConnectionId: 'fixture-desktop-connection', appVersion: 'fixture-app', userAgent: 'fixture-core',
          codexHome: home, desktopLoadedThreadIds: [threadId] }),
        readSettings: async () => ({ threadId, source: 'official-thread-settings', observedAt: Date.now(), rpcEpoch: rpc.epoch,
          observationKind: 'fresh-original-app-settings', binding: 'fixture-desktop-connection', settings }),
      };
    } });
  t.after(async () => {
    bridge.close(); for (const client of ws.clients) client.terminate();
    await new Promise(done => ws.close(done)); await new Promise(done => server.close(done)); database.close(); rmSync(home, { recursive: true, force: true });
  });
  return { bridge, home, calls, echoes, database, providers: () => providers };
}

test('the integrated factory uses source UNIX RPC, actual Pocket ledger and the existing requestId contract', async t => {
  const h = await fixture(t); const result = await h.bridge.request({ operation: 'send', threadId, requestId, text: 'Exact original query', codexHome: h.home, delivery: 'now' });
  assert.equal(result.ok, true); assert.equal(result.turnId, turnId);
  assert.deepEqual(h.calls.find(call => call.method === 'turn/start').params, { threadId, input: [{ type: 'text', text: 'Exact original query', text_elements: [] }], clientUserMessageId: requestId });
  assert.equal(h.database.prepare('SELECT count(*) AS count FROM original_core_attempts').get().count, 1);
  const history = await h.bridge.request({ operation: 'history', threadId, codexHome: h.home });
  assert.equal(history.messages[0].clientMessageId, requestId); assert.equal(history.canStop, false);
  const statuses = await h.bridge.readStatuses({ codexHome: h.home, threadIds: [threadId] });
  assert.equal(statuses.states[0].status, 'idle'); assert.equal(statuses.available, true);
});

test('a source-RPC lost acknowledgment reconnects with a new proof epoch and reconciles without re-sending', async t => {
  const h = await fixture(t, { drop: true }); const payload = { operation: 'send', threadId, requestId, text: 'Exact original query', codexHome: h.home, delivery: 'now' };
  const unknown = await h.bridge.request(payload); assert.equal(unknown.sent, null);
  const accepted = await h.bridge.request(payload); assert.equal(accepted.ok, true); assert.equal(accepted.turnId, turnId);
  assert.equal(h.calls.filter(call => call.method === 'turn/start').length, 1); assert.equal(h.providers(), 2);
});

test('explicit modern configuration never falls back when original-App proof or the private provider is absent', async t => {
  const h = await fixture(t, { verified: false });
  const result = await h.bridge.request({ operation: 'send', threadId, requestId, text: 'Query', codexHome: h.home });
  assert.equal(result.sent, false); assert.equal(h.calls.some(call => call.method.startsWith('turn/')), false);
  const database = new DatabaseSync(':memory:');
  try {
    const deny = createCoreControl({ store: { db: database }, codexHome: h.home, config: { transport: 'original-core', originalCore: { socketPath: '/absent/control.sock' } } });
    assert.equal((await deny.request({ operation: 'history', threadId, codexHome: h.home })).ok, false); deny.close();
    assert.throws(() => createCoreControl({ store: {}, codexHome: h.home, config: { transport: 'unknown' } }), /Unsupported desktop transport/);
    assert.equal(createCoreControl({ store: {}, codexHome: h.home, config: {} }), null);
  } finally { database.close(); }
});

test('integrated Core dispatch preserves legacy unknown or accepted IDs before any native request', async t => {
  const h = await fixture(t);
  h.database.exec('CREATE TABLE dispatches(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,status TEXT NOT NULL)');
  for (const status of ['unknown', 'accepted']) {
    const id = status === 'unknown' ? requestId : turnId;
    h.database.prepare('INSERT INTO dispatches VALUES(?,?,?)').run(id, threadId, status);
    const result = await h.bridge.request({ operation: 'send', threadId, requestId: id, text: 'Exact original query', codexHome: h.home, delivery: 'now' });
    assert.equal(result.sent, null); assert.equal(result.code, 'dispatch_unknown');
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.database.prepare('SELECT count(*) AS count FROM original_core_attempts').get().count, 0);
});
