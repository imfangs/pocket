import test from 'node:test';
import assert from 'node:assert/strict';
import { OriginalCoreAdapter } from '../server/original-core.mjs';

const threadId = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', messageId = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
const activeId = 'dddddddd-dddd-7ddd-8ddd-dddddddddddd', startedId = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
const input = [{ type: 'text', text: 'Exact original query', text_elements: [] }];
const settings = { model: 'fixture-model', modelProvider: 'openai', effort: 'high', cwd: '/synthetic/work',
  approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly' }, activePermissionProfile: { id: ':read-only' }, collaborationMode: null };
function fixture({ active = false, loaded = true, proof = true, drop = false, latest = null } = {}) {
  const calls = [], echoes = [], attempts = new Map();
  const thread = { id: threadId, sessionId: 'fixture-session', cwd: settings.cwd, model: settings.model, modelProvider: settings.modelProvider,
    reasoningEffort: settings.effort, status: { type: active ? 'active' : loaded ? 'idle' : 'notLoaded', ...(active ? { activeFlags: [] } : {}) },
    canAcceptDirectInput: true, ephemeral: false, parentThreadId: null, attachedToThreadId: null };
  const binding = { verified: true, verifiedAt: Date.now(), socketPath: '/synthetic/control.sock', socketIdentity: 'fixture-inode',
    peerPid: 42, peerUid: process.getuid(), peerStartedAt: 'fixture-core-start', appPid: 43, appUid: process.getuid(), appStartedAt: 'fixture-app-start',
    desktopAttached: true, desktopConnectionId: 'fixture-app-connection', appVersion: 'fixture-app-version', userAgent: 'fixture-core-version',
    codexHome: '/synthetic/codex', desktopLoadedThreadIds: [threadId], rpcEpoch: 'fixture-websocket-epoch' };
  const rpc = { socketPath: binding.socketPath, socketIdentity: binding.socketIdentity, epoch: binding.rpcEpoch,
    initialize: async () => ({ codexHome: binding.codexHome, userAgent: binding.userAgent, platformOs: 'macos', platformFamily: 'unix' }),
    async request(method, params) {
      calls.push({ method, params: structuredClone(params) });
      if (method === 'thread/loaded/list') return { data: loaded ? [threadId] : [], nextCursor: null };
      if (method === 'thread/read') return { thread: structuredClone(thread) };
      if (method === 'thread/turns/list') return { data: active ? [{ id: activeId, status: 'inProgress', items: [] }] : latest ? [latest] : [], nextCursor: null };
      if (method === 'thread/items/list') return { data: structuredClone(echoes).reverse(), nextCursor: null };
      if (method === 'turn/start' || method === 'turn/steer') {
        echoes.push({ turnId: startedId, item: { type: 'userMessage', id: 'fixture-user-item', clientId: params.clientUserMessageId, content: params.input } });
        if (drop) throw new Error('fixture_reply_lost');
        return method === 'turn/steer' ? { turnId: activeId } : { turn: { id: startedId, status: 'inProgress', items: [] } };
      }
      throw Error('Unsupported fixture method ' + method);
    },
  };
  const ledger = { durable: true, claim(id, identity) { const old = attempts.get(id); if (old) { assert.deepEqual(old.identity, identity); return false; } attempts.set(id, { identity }); return true; },
    lookup: id => attempts.get(id), accepted(id, turnId) { attempts.get(id).turnId = turnId; } };
  const options = { rpc, ledger, verifyOwner: proof ? async () => ({ ...binding, verifiedAt: Date.now() }) : undefined,
    readHistory: async () => null,
    readSettings: async () => ({ threadId, source: 'official-thread-settings', observedAt: Date.now(), binding: 'fixture-app-connection',
      rpcEpoch: binding.rpcEpoch, observationKind: 'fresh-original-app-settings', settings: structuredClone(settings) }) };
  const adapter = new OriginalCoreAdapter(options);
  return { adapter, options, calls, echoes, attempts, thread, binding };
}
const payload = { operation: 'send', threadId, requestId: messageId, text: input[0].text, codexHome: '/synthetic/codex', delivery: 'now' };

test('an already-loaded original thread sends only the exact original UUID and text without settings overrides', async () => {
  const f = fixture(); const result = await f.adapter.request(payload);
  assert.equal(result.ok, true); assert.equal(result.status, 'accepted');
  assert.deepEqual(f.calls.find(c => c.method === 'turn/start').params, { threadId, clientUserMessageId: messageId, input });
  assert.equal(f.calls.some(c => /resume|start$/.test(c.method) && c.method !== 'turn/start'), false);
});

test('an active original thread steers with the authoritative expected turn instead of opening a turn', async () => {
  const f = fixture({ active: true }); const result = await f.adapter.request(payload);
  assert.equal(result.ok, true); assert.equal(result.turnId, activeId);
  assert.deepEqual(f.calls.find(c => c.method === 'turn/steer').params, { threadId, clientUserMessageId: messageId, input, expectedTurnId: activeId });
  assert.equal(f.calls.some(c => c.method === 'turn/start'), false);
});

test('the send-time probe reads the writable original turn and a pinned send cannot follow a different turn', async () => {
  const f = fixture({ active: true });
  assert.equal(await f.adapter.activeTurn(threadId, payload.codexHome), activeId);
  assert.ok(f.calls.every(call => call.method.startsWith('thread/') && call.method !== 'thread/resume'));
  const result = await f.adapter.request({ ...payload, expectedTurnId: startedId });
  assert.equal(result.sent, false);
  assert.equal(f.attempts.size, 0);
  const input = { ...payload, expectedTurnId: activeId };
  assert.equal((await f.adapter.request(input)).turnId, activeId);
  assert.equal((await f.adapter.request(input)).turnId, activeId);
  assert.equal((await f.adapter.request({ ...input, expectedTurnId: startedId })).code, 'request_identity_mismatch');
  assert.deepEqual(f.calls.filter(call => call.method.startsWith('turn/')).map(call =>
    [call.method, call.params.expectedTurnId, call.params.clientUserMessageId]), [['turn/steer', activeId, messageId]]);
  const idle = fixture();
  assert.equal(await idle.adapter.activeTurn(threadId, payload.codexHome), null);
  assert.equal((await idle.adapter.request(input)).sent, false);
  assert.equal(idle.attempts.size, 0);
});

test('a turn-bound unknown UUID is reconciled only in its original turn', async () => {
  const f = fixture({ active: true, drop: true });
  const input = { ...payload, expectedTurnId: activeId };
  assert.equal((await f.adapter.request(input)).sent, null);
  // The test RPC initially reports the matching bytes in a different turn.
  assert.notEqual(f.echoes[0].turnId, activeId);
  assert.equal((await f.adapter.request(input)).sent, null);
  assert.equal(f.adapter.messages(threadId, { rows: f.echoes, complete: true })[0].clientMessageId, undefined);
  f.echoes[0].turnId = activeId;
  assert.equal((await f.adapter.request(input)).turnId, activeId);
  assert.equal(f.adapter.messages(threadId, { rows: f.echoes, complete: true })[0].clientMessageId, messageId);
  assert.equal(f.calls.filter(call => call.method === 'turn/steer').length, 1);
});

test('an absent original-App proof or an unloaded target never resumes or executes', async () => {
  for (const options of [{ proof: false }, { loaded: false }]) {
    const f = fixture(options); const result = await f.adapter.request(payload);
    assert.equal(result.ok, false); assert.equal(result.sent, false);
    assert.equal(f.calls.some(c => c.method.startsWith('turn/') && !c.method.endsWith('/list') || c.method === 'thread/resume'), false);
  }
});

test('a dropped write reply stays unknown and a second adapter reconciles the exact UUID without another write', async () => {
  const f = fixture({ drop: true }); const result = await f.adapter.request(payload);
  assert.equal(result.ok, false); assert.equal(result.sent, null); assert.equal(result.code, 'dispatch_unknown');
  const next = new OriginalCoreAdapter(f.options); const reconciled = await next.request(payload);
  assert.equal(reconciled.ok, true); assert.equal(reconciled.turnId, startedId);
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1);
});

test('missing settings proof, changed model, blocked active flags and attachments fail before writing', async () => {
  for (const mode of ['missing', 'model', 'blocked', 'attachment']) {
    const f = fixture({ active: mode === 'blocked' });
    if (mode === 'missing') f.adapter.readSettings = undefined;
    if (mode === 'model') f.thread.model = 'foreign-model';
    if (mode === 'blocked') f.thread.status.activeFlags = ['waitingOnApproval'];
    const result = await f.adapter.request({ ...payload, ...(mode === 'attachment' ? { attachments: [{ id: 'unsupported' }] } : {}) });
    assert.equal(result.ok, false); assert.equal(result.sent, false);
    assert.equal(f.calls.some(c => ['turn/start', 'turn/steer', 'thread/resume'].includes(c.method)), false);
  }
});

test('native duplicate UUID echoes, foreign content, and incomplete pagination remain unknown without another write', async () => {
  for (const mode of ['duplicate', 'body', 'cursor']) {
    const f = fixture({ drop: true }); assert.equal((await f.adapter.request(payload)).sent, null);
    if (mode === 'duplicate') f.echoes.push({ ...structuredClone(f.echoes[0]), turnId: activeId });
    if (mode === 'body') f.echoes[0].item.content[0].text = 'Foreign text for the same UUID';
    if (mode === 'cursor') {
      const original = f.options.rpc.request;
      f.options.rpc.request = async (method, params) => method === 'thread/items/list'
        ? { data: structuredClone(f.echoes), nextCursor: 'repeated' } : original.call(f.options.rpc, method, params);
    }
    const result = await f.adapter.request(payload);
    assert.equal(result.sent, null); assert.equal(result.code, 'dispatch_unknown');
    assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1);
  }
});

test('legacy manual, automatic direct, queued automatic and interrupted-resume gates are retained', async () => {
  const cases = [
    { active: true, delivery: undefined, allowed: false },
    { active: true, delivery: 'auto', allowed: false },
    { active: true, delivery: 'now', allowed: true },
    { active: true, delivery: 'auto-now', allowed: true },
    { latest: { id: activeId, status: 'failed' }, delivery: 'auto', allowed: false },
    { latest: { id: activeId, status: 'interrupted' }, delivery: 'auto-now', allowed: false },
    { latest: { id: activeId, status: 'failed' }, delivery: undefined, allowed: true },
    { latest: { id: activeId, status: 'completed' }, delivery: 'auto', allowed: true },
    { latest: { id: activeId, status: 'interrupted' }, delivery: 'resume', resumeAfterTurnId: activeId, allowed: true },
    { latest: { id: activeId, status: 'interrupted' }, delivery: 'resume', resumeAfterTurnId: startedId, allowed: false },
  ];
  for (const value of cases) {
    const f = fixture(value); const result = await f.adapter.request({ ...payload, delivery: value.delivery, ...(value.resumeAfterTurnId ? { resumeAfterTurnId: value.resumeAfterTurnId } : {}) });
    assert.equal(result.ok, value.allowed, JSON.stringify(value));
    assert.equal(f.calls.filter(c => ['turn/start', 'turn/steer'].includes(c.method)).length, value.allowed ? 1 : 0);
  }
});

test('peer PID/start/epoch, settings and model changes during preflight forbid writing', async () => {
  for (const key of ['peerPid', 'peerStartedAt', 'rpcEpoch', 'model']) {
    const f = fixture(); let count = 0; const original = f.options.verifyOwner;
    f.adapter.verifyOwner = async value => {
      const proof = await original(value);
      if (++count === 3) {
        if (key === 'model') f.thread.model = 'changed-model';
        else f.binding[key] = key === 'peerPid' ? 100 : 'changed-instance';
      }
      return proof;
    };
    const result = await f.adapter.request(payload); assert.equal(result.sent, false, key);
    assert.equal(f.calls.some(c => ['turn/start', 'turn/steer'].includes(c.method)), false);
  }
});

test('an after-dispatch binding change stays unknown and never rolls back or replays the turn', async () => {
  const f = fixture(); const original = f.options.rpc.request;
  f.options.rpc.request = async (method, params) => {
    const result = await original.call(f.options.rpc, method, params);
    if (method === 'turn/start') f.binding.peerPid = 100;
    return result;
  };
  const first = await f.adapter.request(payload); assert.equal(first.sent, null);
  await f.adapter.request(payload); assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1);
});

test('history receipts come only from a matching durable request and complete official user content', async () => {
  const f = fixture({ drop: true }); await f.adapter.request(payload);
  f.echoes.push({ turnId: activeId, item: { type: 'userMessage', id: 'foreign-message', clientId: threadId, content: input } });
  const result = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(result.source, 'desktop');
  assert.equal(result.messages.filter(m => m.clientMessageId === messageId).length, 1);
  assert.equal(result.messages.find(m => m.id === 'foreign-message').clientMessageId, undefined);
  f.echoes[0].item.content.push({ type: 'image', url: 'synthetic-unsupported' });
  const incomplete = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(incomplete.messages.find(m => m.id === 'fixture-user-item').clientMessageId, undefined);
});

test('live status maps approval/input waits and never treats a missing App-loaded target as idle', async () => {
  for (const [flags, expected] of [[[], 'running'], [['waitingOnApproval'], 'waiting_approval'], [['waitingOnUserInput'], 'waiting_input']]) {
    const f = fixture({ active: true }); f.thread.status.activeFlags = flags;
    const result = await f.adapter.statuses({ codexHome: payload.codexHome, threadIds: [threadId] });
    assert.equal(result.available, true); assert.equal(result.states[0].status, expected);
  }
  const f = fixture({ loaded: false }); const result = await f.adapter.statuses({ codexHome: payload.codexHome, threadIds: [threadId] });
  assert.equal(result.available, false); assert.deepEqual(result.states, []);
});

test('every proof callback receives only read capability, never the writer or WebSocket', async () => {
  const f = fixture(); const owner = f.options.verifyOwner, read = f.options.readSettings;
  const check = rpc => {
    assert.equal(rpc.ws, undefined); assert.equal(rpc.initialize, undefined); assert.equal(rpc.close, undefined);
    assert.throws(() => rpc.request('turn/start', {}), /core_proof_mutation_forbidden/);
    assert.throws(() => rpc.request('thread/resume', {}), /core_proof_mutation_forbidden/);
  };
  f.adapter.verifyOwner = async context => { check(context.rpc); return owner(context); };
  f.adapter.readSettings = async context => { check(context.rpc); return read(context); };
  assert.equal((await f.adapter.request(payload)).ok, true);
});

test('undefined or malformed permission values cannot become current permission evidence', async () => {
  for (const [key, value] of [['sandboxPolicy', undefined], ['approvalsReviewer', undefined], ['sandboxPolicy', {}],
    ['activePermissionProfile', undefined], ['collaborationMode', undefined], ['approvalPolicy', 'invented'], ['approvalsReviewer', 'invented']]) {
    const f = fixture(); const original = f.options.readSettings;
    f.adapter.readSettings = async context => { const result = await original(context); result.settings[key] = value; return result; };
    assert.equal((await f.adapter.request(payload)).sent, false, key);
    assert.equal(f.calls.some(c => c.method.startsWith('turn/')), false);
  }
});

test('history with duplicate authoritative UUIDs cannot confirm either turn or expose hidden analysis', async () => {
  const f = fixture({ drop: true }); await f.adapter.request(payload);
  f.echoes.push({ ...structuredClone(f.echoes[0]), turnId: activeId },
    { turnId: activeId, item: { type: 'agentMessage', id: 'hidden', text: 'PRIVATE_ANALYSIS', phase: 'analysis' } },
    { turnId: activeId, item: { type: 'agentMessage', id: 'hidden-channel', text: 'PRIVATE_ANALYSIS', channel: 'analysis' } });
  const result = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(result.ok, true); assert.equal(result.messages.some(m => m.clientMessageId === messageId), false);
  assert.equal(JSON.stringify(result).includes('PRIVATE_ANALYSIS'), false);
});

test('idle automatic queue readiness and failed/interrupted identities come from official turns', async () => {
  for (const [status, ready] of [['completed', true], ['failed', false], ['interrupted', false]]) {
    const f = fixture({ latest: { id: activeId, status } });
    const result = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
    assert.equal(result.queueReady, ready); assert.equal(result.latestTurnId, activeId); assert.equal(result.latestTurnStatus, status);
    assert.equal(result.canStop, false); assert.equal(result.canCompact, false);
  }
});

test('visible history identifies the writable original turn independently of saved reading metadata', async () => {
  const history = { operation: 'history', threadId, codexHome: payload.codexHome };
  const f = fixture({ active: true });
  f.adapter.readHistory = async () => ({ activeTurnId: startedId, messages: [{ id: 'saved', role: 'user', text: 'Still readable' }] });
  const live = await f.adapter.request(history);
  assert.equal(live.activeTurnId, activeId);
  assert.equal(live.canSend, true);

  const request = f.options.rpc.request.bind(f.options.rpc);
  f.options.rpc.request = (method, params) => method === 'thread/turns/list'
    ? { data: [activeId, startedId].map(id => ({ id, status: 'inProgress' })) } : request(method, params);
  const ambiguous = await f.adapter.request(history);
  assert.equal(ambiguous.activeTurnId, null);
  assert.equal(ambiguous.canSend, false);
  assert.equal(ambiguous.messages[0].text, 'Still readable');

  f.options.rpc.request = async (method, params) => {
    const result = await request(method, params);
    if (method === 'thread/turns/list') f.thread.status = { type: 'idle' };
    return result;
  };
  const finishedDuringRead = await f.adapter.request(history);
  assert.equal(finishedDuringRead.activeTurnId, null);
  assert.equal(finishedDuringRead.canSend, false);
  assert.equal(finishedDuringRead.messages[0].text, 'Still readable');
});

test('official subAgent source and runtime advancing after the second snapshot cannot execute', async () => {
  const child = fixture(); child.thread.source = { subAgent: { thread_spawn: {} } };
  assert.equal((await child.adapter.request(payload)).sent, false);
  const f = fixture(); const original = f.options.rpc.request;
  f.options.rpc.request = async (method, params) => method === 'thread/turns/list'
    ? { data: [{ id: activeId, status: 'inProgress', items: [] }] } : original.call(f.options.rpc, method, params);
  assert.equal((await f.adapter.request(payload)).sent, false);
  assert.equal(f.calls.some(c => ['turn/start', 'turn/steer'].includes(c.method)), false);
});

test('presentation-equivalent text with different input structure never settles an unknown original UUID', async () => {
  for (const mode of ['elements', 'blocks']) {
    const f = fixture({ drop: true }); await f.adapter.request(payload);
    if (mode === 'elements') f.echoes[0].item.content[0].text_elements = [{ start: 0, end: 5, placeholder: 'fixture' }];
    else f.echoes[0].item.content = [{ type: 'text', text: 'Exact original', text_elements: [] }, { type: 'text', text: 'query', text_elements: [] }];
    assert.equal((await f.adapter.request(payload)).sent, null);
    const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
    assert.equal(history.messages.some(message => message.clientMessageId === messageId), false);
    assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1);
  }
});

function longHistory(f, { includeEcho = false } = {}) {
  const original = f.options.rpc.request;
  f.options.rpc.request = async (method, params) => {
    if (method !== 'thread/items/list') return original.call(f.options.rpc, method, params);
    f.calls.push({ method, params: structuredClone(params) });
    const page = params.cursor ? Number(params.cursor.split('-').at(-1)) : 0;
    return { data: Array.from({ length: 100 }, (_, index) => includeEcho && page === 0 && index === 0 && f.echoes.length
      ? structuredClone(f.echoes[0]) : { turnId: activeId, item: { id: `tool-${page}-${index}`, type: 'commandExecution' } }), nextCursor: `older-${page + 1}` };
  };
}

test('long native history reads a recent window and preserves the existing rich saved projection', async () => {
  const f = fixture(); longHistory(f);
  const messages = [{ id: 'saved-user', role: 'user', turnId: activeId, text: 'Opening request', timestamp: 1,
    attachmentPaths: [{ path: '/synthetic/work/image.png', kind: 'image', name: 'image.png' }] },
    { id: 'saved-progress', role: 'assistant', turnId: activeId, phase: 'commentary', text: 'Progress', timestamp: 2 },
    { id: 'saved-delegation', role: 'user', turnId: activeId, origin: 'codex_delegation', text: 'Derived starting request' }];
  const timing = { turnId: activeId, durationMs: 4 };
  f.adapter.readHistory = async () => ({ source: 'rollout', messages, hasMore: true, turnTiming: timing });
  const result = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(result.ok, true); assert.equal(result.source, 'desktop'); assert.equal(result.canSend, true);
  assert.deepEqual(result.messages, messages); assert.deepEqual(result.turnTiming, timing); assert.equal(result.hasMore, true);
  assert.ok(f.calls.filter(call => call.method === 'thread/items/list').length <= 2);
  assert.equal(f.calls.some(call => ['turn/start', 'turn/steer', 'thread/resume'].includes(call.method)), false);
});

test('a fresh durable submission does not enumerate unrelated old history before sending once', async () => {
  const f = fixture(); longHistory(f);
  assert.equal((await f.adapter.request(payload)).ok, true);
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.ok(f.calls.filter(call => call.method === 'thread/items/list').length <= 2);
  assert.equal(f.attempts.get(messageId).turnId, startedId);
});

test('a truncated history window cannot settle an unknown UUID even when its echo is visible', async () => {
  const f = fixture({ drop: true }); await f.adapter.request(payload); longHistory(f, { includeEcho: true });
  const result = await f.adapter.request(payload);
  assert.equal(result.sent, null); assert.equal(result.code, 'dispatch_unknown');
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(history.ok, true); assert.equal(history.hasMore, true);
  assert.equal(history.messages.some(message => message.clientMessageId === messageId), false);
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('a bounded history maps a native echo only to an already confirmed matching durable turn', async () => {
  const f = fixture(); await f.adapter.request(payload); longHistory(f, { includeEcho: true });
  f.adapter.readHistory = async () => ({ source: 'rollout', hasMore: true,
    messages: [{ id: 'fixture-user-item', role: 'user', turnId: startedId, text: input[0].text, timestamp: 3 }] });
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(history.ok, true); assert.equal(history.messages[0].id, 'fixture-user-item');
  assert.equal(history.messages[0].clientMessageId, messageId);
  f.echoes[0].turnId = activeId;
  const mismatched = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(mismatched.messages.some(message => message.clientMessageId === messageId), false);
});

test('saved text and client IDs never confer a send receipt without matching official evidence', async () => {
  const f = fixture(); longHistory(f);
  f.adapter.readHistory = async () => ({ source: 'rollout', hasMore: false,
    messages: [{ id: 'saved-query', role: 'user', turnId: startedId, text: input[0].text, clientMessageId: messageId }] });
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(history.ok, true); assert.equal(history.hasMore, false);
  assert.equal(history.messages[0].clientMessageId, undefined);
  assert.equal(f.attempts.size, 0); assert.equal(f.calls.some(call => ['turn/start', 'turn/steer'].includes(call.method)), false);
});

test('an empty saved projection cannot hide an already visible native query or reply', async () => {
  const f = fixture(); await f.adapter.request(payload);
  f.echoes.push({ turnId: startedId, item: { id: 'native-reply', type: 'agentMessage', text: 'Latest response', phase: 'final' } });
  f.adapter.readHistory = async () => ({ source: 'rollout', messages: [], hasMore: false });
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.deepEqual(history.messages.map(message => message.id), ['fixture-user-item', 'native-reply']);
  assert.equal(history.messages.find(message => message.role === 'user').clientMessageId, messageId);
});

test('an exact native anchor updates a growing reply and appends new progress while keeping rich saved metadata', async () => {
  const f = fixture();
  f.echoes.push({ turnId: activeId, item: { id: 'shared-reply', type: 'agentMessage', text: 'Growing reply continues', phase: 'commentary' } },
    { turnId: activeId, item: { id: 'new-reply', type: 'agentMessage', text: 'New progress', phase: 'commentary' } });
  f.adapter.readHistory = async () => ({ source: 'rollout', hasMore: true, messages: [
    { id: 'saved-query', role: 'user', turnId: activeId, text: 'Opening request', attachments: [{ name: 'image.png' }] },
    { id: 'shared-reply', role: 'assistant', turnId: activeId, text: 'Growing reply', timestamp: 5, phase: 'commentary' }] });
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.deepEqual(history.messages.map(message => message.id), ['saved-query', 'shared-reply', 'new-reply']);
  assert.equal(history.messages[1].text, 'Growing reply continues'); assert.equal(history.messages[1].timestamp, 5);
  assert.deepEqual(history.messages[0].attachments, [{ name: 'image.png' }]); assert.equal(history.hasMore, true);
});

test('repeated text without an exact ID never transfers a newer send receipt to an older bubble', async () => {
  const f = fixture(); await f.adapter.request(payload);
  f.echoes.unshift({ turnId: startedId, item: { id: 'older-query', type: 'userMessage', content: input } });
  f.adapter.readHistory = async () => ({ source: 'rollout', hasMore: false,
    messages: [{ id: 'older-query', role: 'user', turnId: startedId, text: input[0].text }] });
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(history.messages.find(message => message.id === 'older-query').clientMessageId, undefined);
  assert.equal(history.messages.find(message => message.id === 'fixture-user-item').clientMessageId, messageId);
});

test('a persisted newer tail and full reply cannot be shortened or reordered by a slower native snapshot', async () => {
  const f = fixture();
  f.echoes.push({ turnId: activeId, item: { id: 'shared-reply', type: 'agentMessage', text: 'Full' } },
    { turnId: activeId, item: { id: 'unanchored-native', type: 'agentMessage', text: 'Cannot guess order' } });
  const saved = [{ id: 'shared-reply', turnId: activeId, role: 'assistant', text: 'Full newer reply' },
    { id: 'newer-saved', turnId: activeId, role: 'assistant', text: 'Already persisted latest' }];
  f.adapter.readHistory = async () => ({ source: 'rollout', hasMore: false, messages: saved });
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.deepEqual(history.messages, saved);
});

test('complete history cannot replace an already acknowledged turn identity with a different native echo', async () => {
  const f = fixture(); await f.adapter.request(payload);
  f.echoes[0].turnId = activeId;
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(history.ok, true); assert.equal(history.messages.some(message => message.clientMessageId === messageId), false);
  assert.equal(f.attempts.get(messageId).turnId, startedId);
});

test('saved media-only messages survive the rich reading window', async () => {
  const f = fixture();
  const messages = [{ id: 'image-only', role: 'user', text: '', timestamp: 6,
    attachmentPaths: [{ path: '/synthetic/work/image.png', kind: 'image', name: 'image.png' }] },
    { id: 'generated-image', role: 'assistant', text: '', images: [{ id: 'fixture-image', url: '/synthetic/image' }] }];
  f.adapter.readHistory = async () => ({ source: 'rollout', messages, hasMore: false });
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.deepEqual(history.messages, messages); assert.equal(history.hasMore, false);
});

test('single-message display clipping is distinct from an earlier-history boundary', async () => {
  const f = fixture();
  f.echoes.push({ turnId: activeId, item: { id: 'large-reply', type: 'agentMessage', text: 'x'.repeat(25000) } });
  const history = await f.adapter.request({ operation: 'history', threadId, codexHome: payload.codexHome });
  assert.equal(history.messages[0].text.length, 24000); assert.equal(history.messages[0].truncated, true);
  assert.equal(history.hasMore, false);
});
