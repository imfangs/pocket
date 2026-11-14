import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBridge } from '../server/bridge-process.mjs';
import { readBridgeConfig } from '../server/bridge-config.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const python = readBridgeConfig().python;
const threadId = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const requestId = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
const owner = 'bundled-desktop-fixture';
const clientId = 'bundled-pocket-fixture';
const idle = { id: threadId, hostId: 'local', resumeState: 'resumed',
  threadRuntimeStatus: { type: 'idle' }, requests: [], turns: [] };
const isWrite = call => /start-turn|steer-turn|interrupt|response|model-settings/.test(call.method || '');
const frame = body => {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const header = Buffer.alloc(4); header.writeUInt32LE(bytes.length);
  return Buffer.concat([header, bytes]);
};

async function fixture(t, { versionToken = '13', state = idle, mutateSnapshot, rawSnapshot,
  mutateResponse, writeFailure } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pocket-bundled-ipc-')));
  mkdirSync(join(home, 'ipc'), { mode: 0o700 });
  const app = join(home, 'Fixture.app'); mkdirSync(join(app, 'Contents'), { recursive: true });
  writeFileSync(join(app, 'Contents/Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict>' +
    '<key>CFBundleIdentifier</key><string>com.openai.codex</string></dict></plist>');
  const config = join(home, 'bridge.json');
  writeFileSync(config, JSON.stringify({ python, appPath: app }));
  // An explicit portable config must load this release's vendor, never the
  // maintainer's live module override. The production caller imports it below.
  assert.equal(readBridgeConfig(config).ipcModuleDirectory, join(root, 'vendor/codex-bridge'));
  const calls = [], sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let pending = Buffer.alloc(0);
    const send = message => socket.write(frame(JSON.stringify(message)));
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE(0)) {
        const size = pending.readUInt32LE(0);
        const call = JSON.parse(pending.subarray(4, 4 + size));
        pending = pending.subarray(4 + size); calls.push(call);
        if (call.type === 'request') {
          if (call.method === 'thread-follower-start-turn' && writeFailure === 'eof') {
            socket.end(); continue;
          }
          const response = { type: 'response', requestId: call.requestId, method: call.method,
            resultType: 'success', handledByClientId: owner,
            result: call.method === 'initialize' ? { clientId } : {} };
          if (call.method === 'thread-follower-start-turn' && writeFailure === 'foreign-owner')
            response.handledByClientId = 'foreign-owner';
          const responses = mutateResponse ? mutateResponse(response, call) : response;
          for (const item of Array.isArray(responses) ? responses : [responses]) send(item);
        }
        if (call.type === 'broadcast' && call.params?.following) {
          if (rawSnapshot) { socket.end(rawSnapshot); continue; }
          const message = { type: 'broadcast', method: 'thread-stream-state-changed', version: 13,
            sourceClientId: owner, targetClientIds: [clientId], params: { hostId: 'local',
              conversationId: threadId, change: { type: 'snapshot', conversationState: structuredClone(state) } } };
          if (versionToken === null) delete message.version;
          const messages = mutateSnapshot ? mutateSnapshot(message) : message;
          for (const item of Array.isArray(messages) ? messages : [messages]) {
            let body = JSON.stringify(item);
            if (versionToken !== null) body = body.replace('"version":13', '"version":' + versionToken);
            socket.write(frame(body));
          }
        }
      }
    });
  });
  server.listen(join(home, 'ipc/ipc.sock')); await once(server, 'listening');
  chmodSync(join(home, 'ipc/ipc.sock'), 0o600);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  const invoke = (input = {}) => runBridge({ operation: 'history', threadId, codexHome: home, ...input }, {
    command: python, timeoutMs: 5000,
    args: ['-B', '-c',
      'import os,runpy,sys,json;from pathlib import Path;os.environ["NAVIGATOR_BRIDGE_CONFIG"]=sys.argv[1];' +
      'sys.path.insert(0,str(Path(sys.argv[2]).parent));ns=runpy.run_path(sys.argv[2]);' +
      'assert Path(sys.modules["app_ipc"].__file__).resolve()==Path(sys.argv[3]).resolve();print(json.dumps(ns["main"]()))',
      config, join(root, 'bin/desktop-bridge.py'), join(root, 'vendor/codex-bridge/app_ipc.py')],
  });
  return { calls, invoke };
}

test('bundled IPC v13 production history preserves original snapshot identity', async t => {
  const f = await fixture(t), result = await f.invoke();
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.source, 'desktop');
  assert.equal(result.resumeState, 'resumed'); assert.equal(result.runtime, 'idle');
  assert.equal(result.queueReady, true); assert.equal(f.calls.some(isWrite), false);
  assert.deepEqual(f.calls.filter(call => call.type === 'request').map(call => [call.method, call.version]),
    [['initialize', 0], ['thread-owner-discovery', 1]]);
  assert.equal(f.calls.find(call => call.params?.following).version, 1);
});

test('bundled IPC v11 and v13 retain canonical history and original request receipts', async t => {
  const turn = { turnId: 'fixture-turn', status: 'completed', items: [
    { type: 'userMessage', id: requestId, content: [{ type: 'text', text: 'Synthetic original request' }] },
  ], params: { clientUserMessageId: requestId } };
  const state = { ...idle, latestModel: 'fixture-model', latestReasoningEffort: null,
    turnHistory: { kind: 'canonical', history: { entitiesByKey: { turn },
      islands: [{ entries: [{ value: 'turn' }], newerBoundary: { status: 'exhausted' } }] } } };
  for (const versionToken of ['11', '13']) await t.test(versionToken, async t => {
    const f = await fixture(t, { versionToken, state });
    const result = await f.invoke(); assert.equal(result.ok, true);
    assert.equal(result.messages[0].clientMessageId, requestId);
    const receipt = await f.invoke({ operation: 'send', requestId, text: 'Synthetic original request' });
    assert.equal(receipt.status, 'accepted'); assert.equal(receipt.turnId, turn.turnId);
    assert.equal(f.calls.some(isWrite), false, 'the original native receipt prevents another start');
  });
});

test('bundled IPC rejects versions outside the strict integer 11/13 allowlist before dispatch', async t => {
  for (const token of ['12', '14', '"13"', '11.0', '13.0', 'true', 'false', 'null', null,
    '99999999999999999999999999999999999999999999999999']) await t.test(String(token), async t => {
    const f = await fixture(t, { versionToken: token });
    const result = await f.invoke({ operation: 'send', requestId, text: 'Synthetic guarded request' });
    assert.equal(result.code, 'desktop_protocol_incompatible'); assert.equal(result.sent, false);
    assert.equal(f.calls.some(isWrite), false);
  });
});

test('bundled IPC ignores a former owner without accepting its snapshot', async t => {
  const f = await fixture(t, { mutateSnapshot: message => {
    const foreign = structuredClone(message); foreign.sourceClientId = 'former-owner';
    foreign.params.change.conversationState.threadRuntimeStatus.type = 'systemError';
    return [foreign, message];
  } });
  const result = await f.invoke(); assert.equal(result.ok, true); assert.equal(result.runtime, 'idle');
  assert.equal(f.calls.some(isWrite), false);
});

test('bundled IPC v13 keeps target, host, identity, and snapshot-envelope guards', async t => {
  const cases = {
    'wrong type': m => { m.type = 'request'; },
    'missing source': m => { delete m.sourceClientId; },
    'missing target': m => { delete m.targetClientIds; },
    'non-list target': m => { m.targetClientIds = clientId; },
    'foreign target': m => { m.targetClientIds = ['foreign-client']; },
    'foreign envelope host': m => { m.params.hostId = 'remote'; },
    'non-object params': m => { m.params = []; },
    'missing conversation': m => { delete m.params.conversationId; },
    'empty conversation': m => { m.params.conversationId = ''; },
    'non-object change': m => { m.params.change = []; },
    'missing state': m => { delete m.params.change.conversationState; },
    'non-object state': m => { m.params.change.conversationState = []; },
    'wrong snapshot id': m => { m.params.change.conversationState.id = 'foreign-thread'; },
    'foreign snapshot host': m => { m.params.change.conversationState.hostId = 'remote'; },
  };
  for (const [name, mutate] of Object.entries(cases)) await t.test(name, async t => {
    const f = await fixture(t, { mutateSnapshot: message => { mutate(message); return message; } });
    const result = await f.invoke({ operation: 'send', requestId, text: 'Synthetic guarded request' });
    assert.equal(result.code, 'desktop_protocol_incompatible'); assert.equal(result.sent, false);
    assert.equal(f.calls.some(isWrite), false);
  });
});

test('bundled IPC keeps response method and owner validation', async t => {
  for (const kind of ['wrong method', 'missing owner']) await t.test(kind, async t => {
    const f = await fixture(t, { mutateResponse: (response, call) => {
      if (call.method === 'thread-owner-discovery') {
        if (kind === 'wrong method') response.method = 'foreign-method';
        else delete response.handledByClientId;
      }
      return response;
    } });
    const result = await f.invoke({ operation: 'send', requestId, text: 'Synthetic guarded request' });
    assert.equal(result.code, 'desktop_protocol_incompatible'); assert.equal(result.sent, false);
    assert.equal(f.calls.some(isWrite), false);
  });
});

test('bundled IPC framing and EOF cannot authorize a send', async t => {
  const size = value => { const header = Buffer.alloc(4); header.writeUInt32LE(value); return header; };
  const cases = {
    'zero frame': size(0), 'oversized frame': size(64 * 1024 * 1024 + 1),
    'invalid JSON': frame('{'), 'invalid UTF-8': frame(Buffer.from([0xff])),
    'non-object JSON': frame('[]'), 'partial header EOF': Buffer.from([1, 0]),
    'partial body EOF': Buffer.concat([size(100), Buffer.from('{}')]),
  };
  for (const [name, rawSnapshot] of Object.entries(cases)) await t.test(name, async t => {
    const f = await fixture(t, { rawSnapshot });
    const result = await f.invoke({ operation: 'send', requestId, text: 'Synthetic guarded request' });
    assert.equal(result.sent, false); assert.equal(f.calls.some(isWrite), false);
    assert.equal(result.code, name.includes('EOF') ? 'desktop_unavailable' : 'desktop_protocol_incompatible');
  });
});

test('bundled IPC v13 retains unknown results after a dispatched start', async t => {
  for (const writeFailure of ['eof', 'foreign-owner']) await t.test(writeFailure, async t => {
    const f = await fixture(t, { writeFailure });
    const result = await f.invoke({ operation: 'send', requestId, text: 'Synthetic original request' });
    assert.equal(result.code, 'dispatch_unknown'); assert.equal(result.sent, null);
    const writes = f.calls.filter(isWrite); assert.equal(writes.length, 1);
    assert.equal(writes[0].method, 'thread-follower-start-turn'); assert.equal(writes[0].version, 2);
    assert.equal(writes[0].params.conversationId, threadId);
    assert.equal(writes[0].params.turnStart.request.clientUserMessageId, requestId);
  });
});
