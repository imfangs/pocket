import './helpers/block-native-open.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseClaudeJsonl } from '../server/claude-history.mjs';
import { readClaudeSource } from '../server/claude-source.mjs';
import { makeApp } from '../server/index.mjs';

const SID_IDLE = '11111111-1111-4111-8111-111111111111';
const SID_BUSY = '22222222-2222-4222-8222-222222222222';
const SID_DELETED = '33333333-3333-4333-8333-333333333333';
const SID_CREATED = '44444444-4444-4444-8444-444444444444';

function buildFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pocket-claude-provider-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claudeHome = join(root, '.claude');
  const desktopRoot = join(root, 'Claude-3p');
  const dataDir = join(root, 'pocket-data');
  const projA = join(root, 'work-a/app');
  const projB = join(root, 'work-b/app');
  mkdirSync(join(claudeHome, 'projects/proj-a'), { recursive: true });
  mkdirSync(join(claudeHome, 'projects/proj-b'), { recursive: true });
  mkdirSync(join(claudeHome, 'sessions'), { recursive: true });
  mkdirSync(join(desktopRoot, 'claude-code-sessions/org-1/profile-1/deleted_' + SID_DELETED), { recursive: true });
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });

  const now = Date.now();
  const idleLines = [
    { type: 'custom-title', customTitle: 'Pocket 接入设计', sessionId: SID_IDLE },
    {
      type: 'user',
      uuid: 'u-1',
      promptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      timestamp: new Date(now - 20000).toISOString(),
      cwd: projA,
      gitBranch: 'main',
      message: { role: 'user', content: '<system-reminder>internal</system-reminder>\n帮我检查一下接口结构' },
    },
    {
      type: 'assistant',
      uuid: 'a-1',
      timestamp: new Date(now - 18000).toISOString(),
      requestedModel: 'claude-sonnet-5-5',
      effort: 'high',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '我先查看一下路由文件。' },
          { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'server/index.mjs' } },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'u-tool',
      timestamp: new Date(now - 17000).toISOString(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] },
    },
    {
      type: 'user',
      uuid: 'u-sidechain',
      isSidechain: true,
      timestamp: new Date(now - 16500).toISOString(),
      message: { role: 'user', content: 'subagent prompt should be ignored' },
    },
    {
      type: 'user',
      uuid: 'u-meta',
      isMeta: true,
      timestamp: new Date(now - 16400).toISOString(),
      message: { role: 'user', content: 'meta injection should be ignored' },
    },
    {
      type: 'assistant',
      uuid: 'a-2',
      timestamp: new Date(now - 15000).toISOString(),
      requestedModel: 'claude-sonnet-5-5',
      effort: 'high',
      message: { role: 'assistant', content: [{ type: 'text', text: '接口清晰，可以直接按 Provider 注入。' }] },
    },
    {
      type: 'system',
      subtype: 'turn_duration',
      durationMs: 5000,
      timestamp: new Date(now - 14900).toISOString(),
    },
  ];
  writeFileSync(join(claudeHome, 'projects/proj-a', `${SID_IDLE}.jsonl`), idleLines.map(x => JSON.stringify(x)).join('\n') + '\n');

  const busyLines = [
    {
      type: 'user',
      uuid: 'b-u1',
      promptId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      timestamp: new Date(now - 8000).toISOString(),
      cwd: projB,
      message: { role: 'user', content: '<command-name>/review</command-name><command-args>PR 42</command-args>' },
    },
    {
      type: 'assistant',
      uuid: 'b-a1',
      timestamp: new Date(now - 6000).toISOString(),
      requestedModel: 'claude-opus-5-5',
      message: { role: 'assistant', content: [{ type: 'text', text: '正在检查变更…' }] },
    },
  ];
  writeFileSync(join(claudeHome, 'projects/proj-b', `${SID_BUSY}.jsonl`), busyLines.map(x => JSON.stringify(x)).join('\n') + '\n');
  writeFileSync(join(claudeHome, 'projects/proj-b', `${SID_DELETED}.jsonl`), JSON.stringify({ type: 'user', uuid: 'd-1', message: { role: 'user', content: '已删除会话' } }) + '\n');

  writeFileSync(join(desktopRoot, 'claude-code-sessions/org-1/profile-1/local_idle.json'), JSON.stringify({
    sessionId: 'local_idle',
    cliSessionId: SID_IDLE,
    title: '桌面标题 · Pocket 接入',
    cwd: projA,
    isArchived: false,
    createdAt: now - 30000,
    lastActivityAt: now - 14000,
    lastFocusedAt: now - 25000,
    model: 'claude-sonnet-5-5',
  }));
  writeFileSync(join(desktopRoot, 'claude-code-sessions/org-1/profile-1/local_busy.json'), JSON.stringify({
    sessionId: 'local_busy',
    cliSessionId: SID_BUSY,
    title: '桌面标题 · 正在运行',
    cwd: projB,
    isArchived: false,
    createdAt: now - 10000,
    lastActivityAt: now - 5000,
    lastFocusedAt: now - 5000,
    model: 'claude-opus-5-5',
  }));

  writeFileSync(join(claudeHome, 'sessions/1001.json'), JSON.stringify({
    pid: process.pid,
    sessionId: SID_IDLE,
    status: 'idle',
    statusUpdatedAt: now - 14000,
    cwd: projA,
    entrypoint: 'claude-desktop-3p',
  }));
  writeFileSync(join(claudeHome, 'sessions/1002.json'), JSON.stringify({
    pid: process.pid,
    sessionId: SID_BUSY,
    status: 'busy',
    statusUpdatedAt: now - 1000,
    cwd: projB,
    entrypoint: 'claude-desktop-3p',
  }));

  return { root, claudeHome, desktopRoot, dataDir, projA, projB };
}

test('parseClaudeJsonl filters internal rows, marks commentary/final phases, unwraps commands and paginates', () => {
  const lines = [
    { type: 'custom-title', customTitle: '测试会话' },
    { type: 'user', uuid: 'u1', promptId: 't1', timestamp: '2026-12-08T01:00:00.000Z', message: { role: 'user', content: '<system-reminder>hide</system-reminder>第一问' } },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-12-08T01:00:02.000Z', requestedModel: 'claude-sonnet-5-5', effort: 'medium', message: { role: 'assistant', content: [{ type: 'text', text: '过程说明' }, { type: 'tool_use', id: 'x', name: 'Read', input: {} }] } },
    { type: 'user', uuid: 'tr1', timestamp: '2026-12-08T01:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'file body' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: '2026-12-08T01:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '最终答案' }] } },
    { type: 'system', subtype: 'turn_duration', durationMs: 5000, timestamp: '2026-12-08T01:00:05.100Z' },
    { type: 'user', uuid: 'u2', promptId: 't2', timestamp: '2026-12-08T01:01:00.000Z', message: { role: 'user', content: '<command-name>/goal</command-name><command-args>推进测试</command-args>' } },
    { type: 'assistant', uuid: 'a3', timestamp: '2026-12-08T01:01:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '第二轮答复' }] } },
  ].map(x => JSON.stringify(x)).join('\n');

  const full = parseClaudeJsonl(lines, { limit: 80 });
  assert.equal(full.customTitle, '测试会话');
  assert.equal(full.model, 'claude-sonnet-5-5');
  assert.equal(full.effort, 'medium');
  assert.equal(full.messages.length, 5);
  assert.deepEqual(full.messages.map(m => [m.role, m.phase || null, m.text]), [
    ['user', null, '第一问'],
    ['assistant', 'commentary', '过程说明'],
    ['assistant', 'final_answer', '最终答案'],
    ['user', null, '/goal 推进测试'],
    ['assistant', 'final_answer', '第二轮答复'],
  ]);
  assert.equal(full.messages[2].turnDurationMs, 5000);
  assert.equal(full.hasMore, false);

  const page1 = parseClaudeJsonl(lines, { limit: 2 });
  assert.equal(page1.messages.length, 2);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextBefore, '3');
  const page2 = parseClaudeJsonl(lines, { limit: 2, before: page1.nextBefore });
  assert.deepEqual(page2.messages.map(m => m.id), ['a1', 'a2']);
  assert.equal(page2.hasMore, true);
});

test('readClaudeSource merges desktop metadata, live status, disambiguated project names and excludes deleted sessions', t => {
  const f = buildFixture(t);
  const source = readClaudeSource({ claudeHome: f.claudeHome, desktopRoots: [f.desktopRoot] });
  assert.equal(source.sourceInfo.provider, 'claude');
  assert.equal(source.threads.length, 2);
  assert.equal(source.threads.some(x => x.id === SID_DELETED), false);

  const idle = source.threads.find(x => x.id === SID_IDLE);
  const busy = source.threads.find(x => x.id === SID_BUSY);
  assert.equal(idle.title, '桌面标题 · Pocket 接入');
  assert.equal(idle.hasUnreadTurn, true);
  assert.equal(idle.projectName, 'work-a/app');
  assert.equal(busy.title, '桌面标题 · 正在运行');
  assert.equal(busy.hasUnreadTurn, false);
  assert.equal(busy.projectName, 'work-b/app');
});

test('makeApp(provider=claude) serves catalog, live statuses, history, pagination, idempotent sends, busy guard and stop', async t => {
  const f = buildFixture(t);
  const runnerCalls = [];
  let releaseSlowTurn = null;

  const app = makeApp({
    provider: 'claude',
    machineId: 'ged-claude',
    machineLabel: '格得 · Claude',
    dataDir: f.dataDir,
    claudeHome: f.claudeHome,
    claudeSource: { desktopRoots: [f.desktopRoot] },
    claude: {
      desktopRoots: [f.desktopRoot],
      claudeBin: '/fake/claude',
      baseUrl: 'http://127.0.0.1:3425',
      runner: async ({ cwd, args, onSpawn }) => {
        runnerCalls.push({ cwd, args });
        const prompt = args.at(-1);
        if (prompt === 'LONG_TURN') {
          let killed = false;
          const fakeProc = { kill: () => { killed = true; releaseSlowTurn?.(); } };
          onSpawn?.(fakeProc);
          await new Promise(resolve => { releaseSlowTurn = resolve; });
          return killed
            ? { ok: false, code: 'interrupted' }
            : { ok: true, sessionId: SID_IDLE, turnId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', resultText: 'done' };
        }
        if (!args.includes('--resume')) {
          // New conversation creation
          const newJsonl = join(f.claudeHome, 'projects/proj-a', `${SID_CREATED}.jsonl`);
          writeFileSync(newJsonl, [
            JSON.stringify({ type: 'user', uuid: 'n-u1', timestamp: new Date().toISOString(), cwd, message: { role: 'user', content: prompt } }),
            JSON.stringify({ type: 'assistant', uuid: 'n-a1', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: '新建成功回复' }] } }),
          ].join('\n') + '\n');
          return { ok: true, sessionId: SID_CREATED, turnId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', resultText: '新建成功回复' };
        }
        return { ok: true, sessionId: SID_IDLE, turnId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', resultText: '已收到追问' };
      },
    },
  });

  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const auth = { Authorization: `Bearer ${app.auth.localToken}` };

  // 1. Health & anonymous isolation
  const health = await fetch(`${base}/api/health`).then(r => r.json());
  assert.deepEqual(health, { ok: true, app: 'codex-navigator', machineId: 'ged-claude', provider: 'claude' });
  assert.equal((await fetch(`${base}/api/catalog`)).status, 401);

  // 2. Catalog & live statuses
  const catalog = await fetch(`${base}/api/catalog`, { headers: auth }).then(r => r.json());
  assert.equal(catalog.threads.length, 2);
  const writes = { ...auth, Origin: base, 'Content-Type': 'application/json', 'X-Navigator-Token': catalog.csrfToken };

  const statuses = await fetch(`${base}/api/task-statuses`, { headers: auth }).then(r => r.json());
  assert.equal(statuses.available, true);
  assert.equal(statuses.states.find(s => s.threadId === SID_BUSY).status, 'running');
  assert.equal(statuses.states.find(s => s.threadId === SID_IDLE).status, 'idle');

  // 3. History & Transcript & Pagination
  const idleHist = await fetch(`${base}/api/tasks/${SID_IDLE}/history`, { headers: auth }).then(r => r.json());
  assert.equal(idleHist.runtime, 'idle');
  assert.equal(idleHist.canSend, true);
  assert.equal(idleHist.messages.length, 3);
  assert.equal(idleHist.codexQueueSupported, undefined);

  const busyHist = await fetch(`${base}/api/tasks/${SID_BUSY}/history`, { headers: auth }).then(r => r.json());
  assert.equal(busyHist.runtime, 'active');
  assert.equal(busyHist.canSend, false);

  const page = await fetch(`${base}/api/tasks/${SID_IDLE}/transcript-page?limit=2`, { headers: auth }).then(r => r.json());
  assert.equal(page.messages.length, 2);
  assert.equal(page.hasMore, true);

  // 4. Busy desktop session refuses concurrent write
  const busySend = await fetch(`${base}/api/tasks/${SID_BUSY}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: randomUUID(), text: '不要并发写' }),
  }).then(r => r.json());
  assert.equal(busySend.status, 'rejected');
  assert.equal(busySend.code, 'desktop_busy');
  assert.equal(runnerCalls.length, 0);

  // 5. Idle session sends, deduplicates same requestId, rejects conflicting text
  const rid = randomUUID();
  const sent = await fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: rid, text: '手机继续追问' }),
  }).then(r => r.json());
  assert.equal(sent.status, 'accepted');
  assert.equal(sent.turnId, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
  assert.equal(runnerCalls.length, 1);
  const settingsIdx = runnerCalls[0].args.indexOf('--settings');
  assert.ok(settingsIdx !== -1, 'Configured baseUrl must be passed via --settings override');
  assert.deepEqual(JSON.parse(runnerCalls[0].args[settingsIdx + 1]), {
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: '' },
  });

  const replay = await fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: rid, text: '手机继续追问' }),
  }).then(r => r.json());
  assert.equal(replay.status, 'accepted');
  assert.equal(runnerCalls.length, 1, 'Idempotent replay must not invoke claude twice');

  const conflict = await fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: rid, text: '篡改过的文字' }),
  });
  assert.equal(conflict.status, 409);

  const receipt = await fetch(`${base}/api/tasks/${SID_IDLE}/messages/${rid}`, { headers: auth }).then(r => r.json());
  assert.equal(receipt.status, 'accepted');

  // 6. Stop an in-flight Pocket-initiated turn
  const stopReq = randomUUID();
  const slowPromise = fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: randomUUID(), text: 'LONG_TURN' }),
  }).then(r => r.json());
  await new Promise(resolve => setTimeout(resolve, 40));
  const stopRes = await fetch(`${base}/api/tasks/${SID_IDLE}/stop`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: stopReq }),
  }).then(r => r.json());
  assert.equal(stopRes.status, 'stopped');
  const slowOutcome = await slowPromise;
  assert.equal(slowOutcome.status, 'rejected');
  assert.equal(slowOutcome.code, 'interrupted');

  // 7. Create a new Claude conversation in an allowed workspace
  const createRes = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: randomUUID(), cwd: f.projA, initialQuery: '开启新 Claude 会话' }),
  });
  assert.equal(createRes.status, 202);
  const createdOp = await createRes.json();
  await new Promise(resolve => setTimeout(resolve, 50));
  const polled = await fetch(`${base}/api/task-operations/${createdOp.id}`, { headers: auth }).then(r => r.json());
  assert.equal(polled.status, 'completed');
  assert.equal(polled.threadId, SID_CREATED);
});
