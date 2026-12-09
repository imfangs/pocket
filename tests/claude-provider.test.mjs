import './helpers/block-native-open.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { findClaudeSessionFile, parseClaudeJsonl } from '../server/claude-history.mjs';
import { readClaudeSource } from '../server/claude-source.mjs';
import { ClaudeDesktopService } from '../server/claude-desktop.mjs';
import { DESKTOP_READ, POCKET_CONTENT, assistantContentVersion } from '../server/pocket-content.mjs';
import { NavigatorStore } from '../server/store.mjs';
import { makeApp } from '../server/index.mjs';

const SID_IDLE = '11111111-1111-4111-8111-111111111111';
const SID_BUSY = '22222222-2222-4222-8222-222222222222';
const SID_DELETED = '33333333-3333-4333-8333-333333333333';
const SID_CREATED = '44444444-4444-4444-8444-444444444444';
const SID_ARCHIVED = '55555555-5555-4555-8555-555555555555';

function buildFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pocket-claude-provider-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claudeHome = join(root, '.claude');
  const desktopRoot = join(root, 'Claude-3p');
  const dataDir = join(root, 'pocket-data');
  const projA = join(root, 'work-a/app');
  const projB = join(root, 'work-b/app');
  const projArchived = join(root, 'work-archived/app');
  mkdirSync(join(claudeHome, 'projects/proj-a'), { recursive: true });
  mkdirSync(join(claudeHome, 'projects/proj-b'), { recursive: true });
  mkdirSync(join(claudeHome, 'projects/proj-archived'), { recursive: true });
  mkdirSync(join(claudeHome, 'sessions'), { recursive: true });
  mkdirSync(join(desktopRoot, 'claude-code-sessions/org-1/profile-1/deleted_' + SID_DELETED), { recursive: true });
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  mkdirSync(projArchived, { recursive: true });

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
  writeFileSync(join(claudeHome, 'projects/proj-archived', `${SID_ARCHIVED}.jsonl`), JSON.stringify({
    type: 'user',
    uuid: 'arch-1',
    cwd: projArchived,
    timestamp: new Date(now - 40000).toISOString(),
    message: { role: 'user', content: '归档会话内容' },
  }) + '\n');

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
  writeFileSync(join(desktopRoot, 'claude-code-sessions/org-1/profile-1/local_archived.json'), JSON.stringify({
    sessionId: 'local_archived',
    cliSessionId: SID_ARCHIVED,
    title: '已归档会话',
    cwd: projArchived,
    isArchived: true,
    createdAt: now - 50000,
    lastActivityAt: now - 40000,
    lastFocusedAt: now - 35000,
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

  return { root, claudeHome, desktopRoot, dataDir, projA, projB, projArchived };
}

test('parseClaudeJsonl filters internal rows, marks commentary/final phases, unwraps commands, handles split-line tool_use and errors', () => {
  const lines = [
    { type: 'attachment', data: 'x'.repeat(500) },
    { type: 'api-request', payload: {} },
    { type: 'file-history-snapshot', files: [] },
    { type: 'atis-latch', value: true },
    { type: 'ai-title', aiTitle: 'AI 生成标题' },
    { type: 'custom-title', customTitle: '测试会话' },
    { type: 'user', uuid: 'u-notif', timestamp: '2026-12-08T00:59:00.000Z', message: { role: 'user', content: '<task-notification>background job finished</task-notification>' } },
    { type: 'user', uuid: 'u-interrupted', timestamp: '2026-12-08T00:59:10.000Z', message: { role: 'user', content: '[Request interrupted by user for tool use]' } },
    { type: 'user', uuid: 'u-compact', timestamp: '2026-12-08T00:59:20.000Z', message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } },
    { type: 'user', uuid: 'u1', promptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', timestamp: '2026-12-08T01:00:00.000Z', message: { role: 'user', content: '<system-reminder>hide</system-reminder>第一问' } },
    // Split streaming lines sharing the same message.id (text then tool_use)
    { type: 'assistant', uuid: 'a1-text', timestamp: '2026-12-08T01:00:02.000Z', requestedModel: '<synthetic>', message: { id: 'msg-split-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '过程说明' }] } },
    { type: 'assistant', uuid: 'a1-tool', timestamp: '2026-12-08T01:00:02.500Z', effort: 'medium', message: { id: 'msg-split-1', role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Read', input: {} }] } },
    { type: 'user', uuid: 'tr1', timestamp: '2026-12-08T01:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'file body' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: '2026-12-08T01:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '最终答案' }] } },
    { type: 'system', subtype: 'turn_duration', durationMs: 5000, timestamp: '2026-12-08T01:00:05.100Z' },
    // Pure image & document user turn
    { type: 'user', uuid: 'u-media', timestamp: '2026-12-08T01:00:30.000Z', message: { role: 'user', content: [{ type: 'image', source: {} }, { type: 'document', source: {} }] } },
    { type: 'assistant', uuid: 'a-media', timestamp: '2026-12-08T01:00:35.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '收到图片和附件' }] } },
    { type: 'user', uuid: 'u2', promptId: 't2', timestamp: '2026-12-08T01:01:00.000Z', message: { role: 'user', content: '<command-name>/goal</command-name><command-args>推进测试</command-args>' } },
    { type: 'assistant', uuid: 'a-err', isApiErrorMessage: true, error: 'rate_limit', timestamp: '2026-12-08T01:01:04.000Z', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Rate limited' }] } },
  ].map(x => JSON.stringify(x)).join('\n');

  const full = parseClaudeJsonl(lines, { limit: 80 });
  assert.equal(full.customTitle, '测试会话');
  assert.equal(full.aiTitle, 'AI 生成标题');
  assert.equal(full.model, 'claude-sonnet-5-5', '<synthetic> model must be filtered');
  assert.equal(full.effort, 'medium');
  // u1 must NOT have Claude promptId copied to clientMessageId
  assert.equal(full.messages[0].clientMessageId, undefined);
  assert.deepEqual(full.messages.map(m => [m.role, m.phase || null, m.text]), [
    ['user', null, '第一问'],
    ['assistant', 'commentary', '过程说明'],
    ['assistant', 'final_answer', '最终答案'],
    ['user', null, '[图片] [附件]'],
    ['assistant', 'final_answer', '收到图片和附件'],
    ['user', null, '/goal 推进测试'],
  ]);
  assert.equal(full.messages[2].turnDurationMs, 5000);
  assert.equal(full.turnTiming.status, 'failed');
  assert.equal(typeof full.turnTiming.observedAt, 'number');
  assert.equal(full.turnFailures.length, 1);
  assert.equal(full.turnFailures[0].turnId, 't2');
  assert.equal(full.turnFailures[0].code, 'rate_limit');
  assert.equal(full.hasMore, false);

  // Split-line tool_use mid-turn keeps status inProgress
  const midTurn = parseClaudeJsonl([
    { type: 'user', uuid: 'u1', timestamp: '2026-12-08T01:00:00.000Z', message: { role: 'user', content: '查文件' } },
    { type: 'assistant', uuid: 'a1-t', timestamp: '2026-12-08T01:00:01.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '我来查一下' }] } },
    { type: 'assistant', uuid: 'a1-u', timestamp: '2026-12-08T01:00:02.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu', name: 'Read', input: {} }] } },
  ].map(x => JSON.stringify(x)).join('\n'));
  assert.equal(midTurn.messages[1].phase, 'commentary');
  assert.equal(midTurn.turnTiming.status, 'inProgress');
  assert.equal(midTurn.turnTiming.durationMs, null);

  // Pagination & char budget cap (160000 chars)
  const bigLines = [];
  for (let i = 0; i < 15; i++) {
    bigLines.push(JSON.stringify({
      type: 'assistant',
      uuid: `big-${i}`,
      timestamp: new Date(1700000000000 + i * 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'a'.repeat(15000) }] },
    }));
  }
  const capped = parseClaudeJsonl(bigLines.join('\n'), { limit: 80 });
  assert.equal(capped.messages.length, 10, '10 * 15000 = 150000 <= 160000, 11th would exceed');
  assert.equal(capped.hasMore, true);
  assert.equal(capped.nextBefore, '5');
});

test('readClaudeSource merges metadata, filters archived-only projects, prefers newer mtimeNs, sets DESKTOP_READ and ai-title', t => {
  const f = buildFixture(t);
  // Make SID_IDLE focused after lastActivityAt to verify DESKTOP_READ
  const now = Date.now();
  const sidAiTitle = '66666666-6666-4666-8666-666666666666';
  const oldPath = join(f.claudeHome, 'projects/proj-a', `${sidAiTitle}.jsonl`);
  const newPath = join(f.claudeHome, 'projects/proj-b', `${sidAiTitle}.jsonl`);
  writeFileSync(oldPath, JSON.stringify({ type: 'user', uuid: 'old-u', cwd: f.projA, message: { role: 'user', content: 'old copy' } }) + '\n');
  writeFileSync(newPath, [
    JSON.stringify({ type: 'ai-title', aiTitle: '来自 AI 标题' }),
    JSON.stringify({ type: 'user', uuid: 'new-u', cwd: f.projB, message: { role: 'user', content: 'newer copy' } }),
    JSON.stringify({ type: 'assistant', uuid: 'new-a', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(20000) }] } }),
  ].join('\n') + '\n');
  const olderDate = new Date(now - 60000);
  const newerDate = new Date(now - 1000);
  utimesSync(oldPath, olderDate, olderDate);
  utimesSync(newPath, newerDate, newerDate);

  // Add a focused non-busy desktop session to test DESKTOP_READ
  const sidRead = '77777777-7777-4777-8777-777777777777';
  writeFileSync(join(f.claudeHome, 'projects/proj-a', `${sidRead}.jsonl`), [
    JSON.stringify({ type: 'user', uuid: 'r-u', cwd: f.projA, timestamp: new Date(now - 10000).toISOString(), message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'assistant', uuid: 'r-a', timestamp: new Date(now - 9000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } }),
  ].join('\n') + '\n');
  writeFileSync(join(f.desktopRoot, 'claude-code-sessions/org-1/profile-1/local_read.json'), JSON.stringify({
    sessionId: 'local_read',
    cliSessionId: sidRead,
    title: '已读会话',
    cwd: f.projA,
    isArchived: false,
    createdAt: now - 12000,
    lastActivityAt: now - 9000,
    lastFocusedAt: now - 5000,
  }));

  const source = readClaudeSource({ claudeHome: f.claudeHome, desktopRoots: [f.desktopRoot] });
  assert.equal(source.sourceInfo.provider, 'claude');
  assert.equal(source.threads.some(x => x.id === SID_DELETED), false);
  // Archived-only project must not appear in sidebar projects
  assert.equal(source.projects.some(p => p.paths.includes(f.projArchived)), false);

  const idle = source.threads.find(x => x.id === SID_IDLE);
  const busy = source.threads.find(x => x.id === SID_BUSY);
  const aiThread = source.threads.find(x => x.id === sidAiTitle);
  const readThread = source.threads.find(x => x.id === sidRead);
  assert.equal(idle.title, '桌面标题 · Pocket 接入');
  assert.equal(idle.hasUnreadTurn, true);
  assert.equal(idle.projectName, 'work-a/app');
  assert.equal(busy.title, '桌面标题 · 正在运行');
  assert.equal(busy.hasUnreadTurn, false);
  assert.equal(busy[DESKTOP_READ], undefined, 'busy session must not set DESKTOP_READ');
  assert.equal(readThread[DESKTOP_READ], true, 'focused non-busy desktop session sets DESKTOP_READ');
  assert.equal(readThread[POCKET_CONTENT].readable, true);
  assert.equal(readThread[POCKET_CONTENT].turnState, 'ended');
  // Duplicate UUID picks newer mtimeNs + aiTitle + untruncated assistantContentVersion with readable:false
  assert.equal(aiThread.title, '来自 AI 标题');
  assert.equal(aiThread[POCKET_CONTENT].readable, false);
  assert.equal(aiThread[POCKET_CONTENT].version, assistantContentVersion('new-a', 'x'.repeat(20000), 'final_answer'));

  // Symlink outside projects/ is rejected by containment
  const outsideFile = join(f.root, 'outside.jsonl');
  writeFileSync(outsideFile, '{"type":"user","message":{"role":"user","content":"secret"}}\n');
  const sidEscape = '88888888-8888-4888-8888-888888888888';
  symlinkSync(outsideFile, join(f.claudeHome, 'projects/proj-a', `${sidEscape}.jsonl`));
  assert.equal(findClaudeSessionFile(f.claudeHome, sidEscape), null);
});

test('makeApp(provider=claude) serves model/rename contracts, echo binding, two-phase send, lifecycle, pagination, stop and security guards', async t => {
  const f = buildFixture(t);
  const runnerCalls = [];
  let releaseSlowTurn = null;
  let releaseTwoPhaseTurn = null;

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
      apiKey: '',
      runner: async ({ cwd, args, onSpawn, onStarted }) => {
        const settingsIdx = args.indexOf('--settings');
        const settingsFile = settingsIdx !== -1 ? args[settingsIdx + 1] : null;
        const settingsContent = settingsFile && existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : null;
        const settingsMode = settingsFile && existsSync(settingsFile) ? (statSync(settingsFile).mode & 0o777) : null;
        runnerCalls.push({ cwd, args, settingsFile, settingsContent, settingsMode });
        const prompt = args.at(-1);
        if (prompt === 'TWO_PHASE_FAIL') {
          const tid = '99999999-9999-4999-8999-999999999999';
          onStarted?.({ sessionId: SID_IDLE, turnId: tid });
          await new Promise(resolve => { releaseTwoPhaseTurn = resolve; });
          return { ok: false, code: 'claude_turn_failed', error: 'upstream 502', sessionId: SID_IDLE, turnId: tid };
        }
        if (prompt === 'LONG_TURN') {
          let killed = false;
          const fakeProc = { kill: () => { killed = true; releaseSlowTurn?.(); } };
          onSpawn?.(fakeProc);
          onStarted?.({ sessionId: SID_IDLE, turnId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' });
          await new Promise(resolve => { releaseSlowTurn = resolve; });
          return killed
            ? { ok: false, code: 'interrupted', sessionId: SID_IDLE, turnId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }
            : { ok: true, sessionId: SID_IDLE, turnId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', resultText: 'done' };
        }
        if (prompt === 'CANCEL_CREATE') {
          let killed = false;
          let release;
          const fakeProc = { kill: () => { killed = true; release?.(); } };
          onSpawn?.(fakeProc);
          await new Promise(resolve => { release = resolve; });
          return { ok: false, code: killed ? 'interrupted' : 'claude_turn_failed' };
        }
        if (!args.includes('--resume')) {
          const newJsonl = join(f.claudeHome, 'projects/proj-a', `${SID_CREATED}.jsonl`);
          writeFileSync(newJsonl, [
            JSON.stringify({ type: 'user', uuid: 'n-u1', timestamp: new Date().toISOString(), cwd, message: { role: 'user', content: prompt } }),
            JSON.stringify({ type: 'assistant', uuid: 'n-a1', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: '新建成功回复' }] } }),
          ].join('\n') + '\n');
          return { ok: true, sessionId: SID_CREATED, turnId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', resultText: '新建成功回复' };
        }
        // Echo the user prompt into the idle JSONL to verify dispatch echo matching
        appendFileSync(join(f.claudeHome, 'projects/proj-a', `${SID_IDLE}.jsonl`), JSON.stringify({
          type: 'user',
          uuid: 'u-echo-1',
          promptId: randomUUID(),
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: prompt },
        }) + '\n');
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
  const writes = { ...auth, Origin: base, 'Content-Type': 'application/json', 'X-Navigator-Token': catalog.csrfToken };

  // Model settings & rename inspect contracts
  const modelSettings = await fetch(`${base}/api/tasks/${SID_IDLE}/model-settings`, { headers: auth }).then(r => r.json());
  assert.equal(modelSettings.threadId, SID_IDLE);
  assert.equal(modelSettings.source, 'saved');
  assert.deepEqual(modelSettings.current, { model: 'claude-sonnet-5-5', effort: 'high' });
  assert.equal(modelSettings.revision, null);
  assert.deepEqual(modelSettings.models, []);
  assert.equal(modelSettings.canChange, false);
  assert.equal(typeof modelSettings.checkedAt, 'number');

  const renameInspect = await fetch(`${base}/api/tasks/${SID_IDLE}/name`, { headers: auth }).then(r => r.json());
  assert.deepEqual(renameInspect, {
    threadId: SID_IDLE,
    title: '桌面标题 · Pocket 接入',
    canRename: false,
    reason: 'Claude 会话暂不支持远程改名',
  });

  // open-only & PUT attachments return 409
  const openRes = await fetch(`${base}/api/open/${SID_IDLE}`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ intent: 'open-only' }),
  });
  assert.equal(openRes.status, 409);

  // Invalid image bytes are rejected with 415 by attachment validator
  const uploadRes = await fetch(`${base}/api/tasks/${SID_IDLE}/attachments/${randomUUID()}?name=test.png`, {
    method: 'PUT',
    headers: { ...auth, Origin: base, 'X-Navigator-Token': catalog.csrfToken, 'Content-Type': 'image/png' },
    body: Buffer.from([1, 2, 3]),
  });
  assert.equal(uploadRes.status, 415);

  // 3. History, Transcript (with PocketContent readable:true) & Pagination contract
  const idleHist = await fetch(`${base}/api/tasks/${SID_IDLE}/history`, { headers: auth }).then(r => r.json());
  assert.equal(idleHist.runtime, 'idle');
  assert.equal(idleHist.canSend, true);
  assert.equal(idleHist.messages.length, 3);
  assert.equal(idleHist.messages[0].clientMessageId, undefined);
  assert.equal(typeof idleHist.turnTiming.observedAt, 'number');
  assert.equal(idleHist.turnTiming.durationMs, 5000);

  const idleTranscript = await fetch(`${base}/api/tasks/${SID_IDLE}/transcript`, { headers: auth }).then(r => r.json());
  assert.equal(idleTranscript.readObservation, null);
  assert.equal(idleTranscript.pocketContent.known, true);
  assert.equal(idleTranscript.pocketContent.messageId, 'a-2');

  const busyHist = await fetch(`${base}/api/tasks/${SID_BUSY}/history`, { headers: auth }).then(r => r.json());
  assert.equal(busyHist.runtime, 'active');
  assert.equal(busyHist.canSend, false);
  assert.ok(busyHist.activeTurnId, 'desktopBusy must return a valid activeTurnId');
  assert.equal(typeof busyHist.turnTiming.observedAt, 'number');
  assert.equal(busyHist.turnTiming.status, 'inProgress');

  const page1 = await fetch(`${base}/api/tasks/${SID_IDLE}/transcript-page?limit=2`, { headers: auth }).then(r => r.json());
  assert.equal(page1.source, 'rollout');
  assert.equal(page1.messages.length, 2);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextCursor, '1');
  assert.deepEqual(page1.page, { kind: 'recent' });

  const page2 = await fetch(`${base}/api/tasks/${SID_IDLE}/transcript-page?limit=2&before=${page1.nextCursor}`, { headers: auth }).then(r => r.json());
  assert.deepEqual(page2.page, { kind: 'older' });
  assert.equal(page2.messages.length, 1);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);

  // 4. Busy desktop session refuses concurrent write
  const busySend = await fetch(`${base}/api/tasks/${SID_BUSY}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: randomUUID(), text: '不要并发写' }),
  }).then(r => r.json());
  assert.equal(busySend.status, 'rejected');
  assert.equal(busySend.code, 'desktop_busy');

  // 5. Idle session sends (mock runner without onStarted), uses 0600 settings temp file without empty token, echoes clientMessageId
  const rid = randomUUID().toUpperCase();
  const sent = await fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: rid, text: '手机继续追问' }),
  }).then(r => r.json());
  assert.equal(sent.status, 'accepted');
  assert.equal(sent.requestId, rid.toLowerCase());
  assert.equal(sent.turnId, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
  assert.deepEqual(runnerCalls[0].settingsContent, { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' } });
  assert.equal(runnerCalls[0].settingsMode, 0o600);
  // Temp file must be unlinked after runner finishes
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(existsSync(runnerCalls[0].settingsFile), false);

  // Verify echo matching in both history & transcript
  const afterEchoHist = await fetch(`${base}/api/tasks/${SID_IDLE}/history`, { headers: auth }).then(r => r.json());
  const echoedMsg = afterEchoHist.messages.find(m => m.id === 'u-echo-1');
  assert.equal(echoedMsg.clientMessageId, rid.toLowerCase());
  const afterEchoTranscript = await fetch(`${base}/api/tasks/${SID_IDLE}/transcript`, { headers: auth }).then(r => r.json());
  assert.equal(afterEchoTranscript.messages.find(m => m.id === 'u-echo-1').clientMessageId, rid.toLowerCase());

  // Idempotent replay & conflict
  const replay = await fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: rid, text: '手机继续追问' }),
  }).then(r => r.json());
  assert.equal(replay.status, 'accepted');
  assert.equal(runnerCalls.length, 1);

  const conflict = await fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: rid, text: '篡改过的文字' }),
  });
  assert.equal(conflict.status, 409);

  // 5b. Two-phase send: accepted immediately on onStarted; later failure appears in history().turnFailures
  const twoPhaseRid = randomUUID();
  const twoPhaseRes = await fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: twoPhaseRid, text: 'TWO_PHASE_FAIL' }),
  }).then(r => r.json());
  assert.equal(twoPhaseRes.status, 'accepted');
  assert.equal(twoPhaseRes.turnId, '99999999-9999-4999-8999-999999999999');
  // Still active while background runner has not resolved
  const duringTwoPhase = await fetch(`${base}/api/tasks/${SID_IDLE}/history`, { headers: auth }).then(r => r.json());
  assert.equal(duringTwoPhase.runtime, 'active');
  assert.equal(duringTwoPhase.activeTurnId, '99999999-9999-4999-8999-999999999999');
  releaseTwoPhaseTurn();
  await new Promise(resolve => setTimeout(resolve, 30));
  const afterTwoPhaseFail = await fetch(`${base}/api/tasks/${SID_IDLE}/history`, { headers: auth }).then(r => r.json());
  assert.equal(afterTwoPhaseFail.runtime, 'idle');
  assert.equal(afterTwoPhaseFail.turnFailures.some(x => x.turnId === '99999999-9999-4999-8999-999999999999' && x.message === 'upstream 502'), true);

  // 6. StopExecution contract: unknown receipt -> not_found; idle -> ended; active -> stopped with expectedTurnId
  const unknownStop = await fetch(`${base}/api/tasks/${SID_IDLE}/stop/${randomUUID()}`, { headers: auth }).then(r => r.json());
  assert.equal(unknownStop.status, 'not_found');

  const idleStop = await fetch(`${base}/api/tasks/${SID_IDLE}/stop`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: randomUUID(), expectedTurnId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }),
  }).then(r => r.json());
  assert.equal(idleStop.status, 'ended');

  const slowSend = await fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: randomUUID(), text: 'LONG_TURN' }),
  }).then(r => r.json());
  assert.equal(slowSend.status, 'accepted');

  // Wrong expectedTurnId does not kill the running turn
  const wrongStop = await fetch(`${base}/api/tasks/${SID_IDLE}/stop`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: randomUUID(), expectedTurnId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }),
  }).then(r => r.json());
  assert.equal(wrongStop.status, 'ended');

  const stopReq = randomUUID();
  const stopRes = await fetch(`${base}/api/tasks/${SID_IDLE}/stop`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: stopReq, expectedTurnId: slowSend.turnId }),
  }).then(r => r.json());
  assert.equal(stopRes.status, 'stopped');
  assert.equal(stopRes.targetTurnId, slowSend.turnId);
  const stopReceipt = await fetch(`${base}/api/tasks/${SID_IDLE}/stop/${stopReq}`, { headers: auth }).then(r => r.json());
  assert.equal(stopReceipt.status, 'stopped');

  // 7. CreateLocation & TaskOperation contract (locationId + cancel)
  const opts = await fetch(`${base}/api/tasks/create-options`, { headers: auth }).then(r => r.json());
  assert.equal(opts.available, true);
  assert.equal(opts.canCreate, true);
  assert.equal(opts.supportsInitialAttachments, true);
  const locA = opts.locations.find(l => l.cwd === f.projA);
  assert.ok(locA);
  assert.equal(locA.id, createHash('sha256').update(`${f.projA}:${locA.projectId}`).digest('hex'));

  const createReqId = randomUUID();
  const createRes = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: createReqId, locationId: locA.id, initialQuery: '开启新 Claude 会话' }),
  });
  assert.equal(createRes.status, 202);
  const createdOp = await createRes.json();
  assert.equal(createdOp.requestId, createReqId);
  assert.equal(createdOp.operation, 'create');
  assert.equal(createdOp.status, 'pending');
  assert.equal(createdOp.cwd, f.projA);
  await new Promise(resolve => setTimeout(resolve, 50));
  const polled = await fetch(`${base}/api/task-operations/${createdOp.requestId}`, { headers: auth }).then(r => r.json());
  assert.equal(polled.status, 'succeeded');
  assert.equal(polled.threadId, SID_CREATED);

  // Cancel in-flight create operation
  const cancelCreateReqId = randomUUID();
  const cancelCreateRes = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: cancelCreateReqId, locationId: locA.id, initialQuery: 'CANCEL_CREATE' }),
  });
  assert.equal(cancelCreateRes.status, 202);
  await new Promise(resolve => setTimeout(resolve, 20));
  const cancelledOp = await fetch(`${base}/api/task-operations/${cancelCreateReqId}/cancel`, {
    method: 'POST',
    headers: writes,
  }).then(r => r.json());
  assert.equal(cancelledOp.status, 'cancelled');
});

test('ClaudeDesktopService recovers stale pending dispatches, migrates legacy table, rejects missing cwd, and supports real two-phase defaultClaudeRunner', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pocket-claude-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claudeHome = join(root, '.claude');
  const dataDir = join(root, 'data');
  const validCwd = join(root, 'proj');
  mkdirSync(join(claudeHome, 'projects/p1'), { recursive: true });
  mkdirSync(validCwd, { recursive: true });

  // Create a legacy claude_dispatches table WITHOUT matched_message_id and with a stale pending row
  const store = new NavigatorStore(dataDir);
  t.after(() => store.close());
  const staleId = randomUUID();
  store.db.exec(`CREATE TABLE claude_dispatches(
    id TEXT PRIMARY KEY COLLATE NOCASE,
    thread_id TEXT NOT NULL,
    text TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    turn_id TEXT,
    code TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  store.db.prepare(
    'INSERT INTO claude_dispatches VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(staleId, SID_IDLE, 'stale', 'abc', 'pending', null, null, null, Date.now() - 5000, Date.now() - 5000);

  // Fake executable emitting system/init immediately then exiting after 200ms
  const doneMarker = join(root, 'child-done.txt');
  const fakeBin = join(root, 'fake-claude.mjs');
  writeFileSync(fakeBin, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '${SID_IDLE}', uuid: '12345678-1234-4123-8123-1234567890ab' }));
setTimeout(() => {
  writeFileSync(${JSON.stringify(doneMarker)}, 'done');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: '${SID_IDLE}', uuid: '12345678-1234-4123-8123-1234567890ab', result: 'ok' }));
  process.exit(0);
}, 200);
`, { mode: 0o755 });
  chmodSync(fakeBin, 0o755);

  const service = new ClaudeDesktopService(store, claudeHome, {
    claudeBin: fakeBin,
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: 'secret-token-xyz',
  });
  t.after(() => service.close());

  // 1. Legacy table migrated & stale pending recovered to unknown
  const cols = store.db.prepare('PRAGMA table_info(claude_dispatches)').all().map(c => c.name);
  assert.ok(cols.includes('matched_message_id'));
  const staleReceipt = service.getReceipt(SID_IDLE, staleId);
  assert.equal(staleReceipt.status, 'unknown');

  // 2. Missing cwd throws 409 instead of falling back to process.cwd()
  store.sync({
    threads: [
      { id: SID_IDLE, hostId: 'local', title: 'Missing CWD', cwd: join(root, 'does-not-exist'), archived: false, createdAt: Date.now(), updatedAt: Date.now() },
      { id: SID_BUSY, hostId: 'local', title: 'Valid CWD', cwd: validCwd, archived: false, createdAt: Date.now(), updatedAt: Date.now() },
    ],
    projects: [],
    sourceInfo: { syncedAt: Date.now(), active: 2, archived: 0, total: 2, provider: 'claude' },
  });
  await assert.rejects(
    () => service.send(SID_IDLE, { requestId: randomUUID(), text: 'hello' }),
    err => err.status === 409,
  );

  // 3. Real defaultClaudeRunner accepts immediately on system/init before child exits
  const res = await service.send(SID_BUSY, { requestId: randomUUID(), text: 'run real child' });
  assert.equal(res.status, 'accepted');
  assert.equal(res.turnId, '12345678-1234-4123-8123-1234567890ab');
  assert.equal(service.isDispatching(SID_BUSY), true, 'child should still be running in background');
  assert.equal(existsSync(doneMarker), false, 'send() must resolve before child exits');
  // Wait for child to finish and clean up
  for (let i = 0; i < 40 && service.isDispatching(SID_BUSY); i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(service.isDispatching(SID_BUSY), false);
  assert.equal(existsSync(doneMarker), true);
});

test('parseClaudeJsonl extracts AskUserQuestion and wrap_up questions/options, deduplicates calls, orders wrap_up after final reply, and tracks answered state', () => {
  const sid = '55555555-5555-4555-8555-555555555555';
  const lines = [
    // Turn 1: AskUserQuestion (duplicate tool_use line + answered tool_result) followed by wrap_up
    JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'turn-1', timestamp: '2026-12-09T01:00:00.000Z', message: { role: 'user', content: '准备发布' } }),
    JSON.stringify({
      type: 'assistant', uuid: 'a1-q-dup', timestamp: '2026-12-09T01:00:02.000Z',
      message: {
        id: 'm-q1', role: 'assistant',
        content: [{
          type: 'tool_use', id: 'call_ask_1', name: 'AskUserQuestion',
          input: {
            questions: [
              {
                header: '发布方式',
                question: '希望用哪种方式发布？',
                multiSelect: false,
                options: [
                  { label: '预约预览', description: '先预约两周后公开，方便手机审片' },
                  { label: '立即发布', description: '现在直接公开' },
                ],
              },
            ],
          },
        }],
      },
    }),
    // Duplicate streaming chunk with same tool_use id must be ignored
    JSON.stringify({
      type: 'assistant', uuid: 'a1-q-dup2', timestamp: '2026-12-09T01:00:03.000Z',
      message: {
        id: 'm-q1', role: 'assistant',
        content: [{
          type: 'tool_use', id: 'call_ask_1', name: 'AskUserQuestion',
          input: {
            questions: [{ header: '发布方式', question: '希望用哪种方式发布？', options: [{ label: '预约预览' }] }],
          },
        }],
      },
    }),
    JSON.stringify({
      type: 'user', uuid: 'u1-ans', timestamp: '2026-12-09T01:00:10.000Z',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result', tool_use_id: 'call_ask_1',
          content: 'Your questions have been answered: "希望用哪种方式发布？"="预约预览". You can now continue with these answers in mind.',
        }],
      },
    }),
    // wrap_up called BEFORE closing text (matching real Claude Desktop transcript order)
    JSON.stringify({
      type: 'assistant', uuid: 'a1-wrap', timestamp: '2026-12-09T01:00:15.000Z',
      message: {
        id: 'm-w1', role: 'assistant',
        content: [{
          type: 'tool_use', id: 'call_wrap_1', name: 'mcp__ccd_turn__wrap_up',
          input: {
            ask: '下一步要直接提交代码还是先看预览？',
            actions: [{ action: 'commit' }, { label: '先看预览' }],
            recap: '已完成预约准备。',
          },
        }],
      },
    }),
    JSON.stringify({
      type: 'user', uuid: 'u1-wrap-res', timestamp: '2026-12-09T01:00:16.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_wrap_1', content: 'Shown in the next-step box.' }] },
    }),
    JSON.stringify({
      type: 'assistant', uuid: 'a1-final', timestamp: '2026-12-09T01:00:18.000Z',
      message: { id: 'm-final1', role: 'assistant', content: [{ type: 'text', text: '已按预约预览完成准备，请确认下一步。' }] },
    }),
  ].join('\n');

  const parsed = parseClaudeJsonl(lines, { sessionId: sid });
  // Only 1 question message for call_ask_1 (deduped), followed by projected user answer, then final reply, then deferred wrap_up
  assert.equal(parsed.messages.filter(m => m.id === 'q:call_ask_1').length, 1);
  assert.equal(parsed.messages.find(m => m.id === 'q:call_ask_1').isQuestion, true);
  assert.match(parsed.messages.find(m => m.id === 'q:call_ask_1').text, /先预约两周后公开/);
  assert.equal(parsed.messages.find(m => m.id === 'u1-ans:ans:call_ask_1')?.text, '预约预览');
  // Final closing prose stays final_answer and comes BEFORE deferred wrap_up question
  const finalIdx = parsed.messages.findIndex(m => m.id === 'a1-final');
  const wrapIdx = parsed.messages.findIndex(m => m.id === 'q:call_wrap_1');
  assert.ok(finalIdx >= 0 && wrapIdx > finalIdx, 'wrap_up question must appear after closing assistant reply');
  assert.equal(parsed.messages[finalIdx].phase, 'final_answer');
  assert.equal(parsed.turnTiming.status, 'completed');

  // Answered AskUserQuestion is excluded from asyncQuestions; unanswered latest wrap_up is included with mapped action label
  assert.equal(parsed.asyncQuestions.length, 1);
  assert.equal(parsed.asyncQuestions[0].sourceMessageId, 'q:call_wrap_1');
  assert.equal(parsed.asyncQuestions[0].title, '下一步要直接提交代码还是先看预览？');
  assert.deepEqual(parsed.asyncQuestions[0].options, ['提交代码', '先看预览']);
  assert.match(parsed.asyncQuestions[0].key, /^[a-f0-9]{64}$/);
  assert.equal(parsed.hasPendingQuestions, true);

  // Once the user sends a follow-up in turn-2, turn-1's wrap_up leaves asyncQuestions
  const turn2 = lines + '\n' + JSON.stringify({
    type: 'user', uuid: 'u2', promptId: 'turn-2', timestamp: '2026-12-09T01:01:00.000Z',
    message: { role: 'user', content: '先看预览' },
  });
  const afterReply = parseClaudeJsonl(turn2, { sessionId: sid });
  assert.equal(afterReply.asyncQuestions.length, 0);
  assert.equal(afterReply.hasPendingQuestions, false);
});

test('makeApp(provider=claude) exposes asyncQuestions and handles POST /questions/:key/answer idempotently', async t => {
  const f = buildFixture(t);
  const SID_Q = '66666666-6666-4666-8666-666666666666';
  const jsonlPath = join(f.claudeHome, 'projects/proj-a', `${SID_Q}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({ type: 'user', uuid: 'qu1', promptId: 'qturn-1', timestamp: '2026-12-09T02:00:00.000Z', cwd: f.projA, message: { role: 'user', content: '帮我看下两个选项' } }),
    JSON.stringify({
      type: 'assistant', uuid: 'qa1', timestamp: '2026-12-09T02:00:02.000Z',
      message: {
        id: 'qm1', role: 'assistant',
        content: [{
          type: 'tool_use', id: 'call_multi_1', name: 'AskUserQuestion',
          input: {
            questions: [
              { header: '方案', question: '选择哪种实现方案？', options: [{ label: '方案 A', description: '最小改动' }, { label: '方案 B', description: '完整重构' }] },
              { header: '范围', question: '是否顺手发布？', options: [{ label: '一起发布' }, { label: '先只提交' }] },
            ],
          },
        }],
      },
    }),
  ].join('\n') + '\n');

  const dispatchedPrompts = [];
  const app = makeApp({
    provider: 'claude',
    dataDir: f.dataDir,
    claudeHome: f.claudeHome,
    machineId: 'ged-claude',
    claudeSource: { desktopRoots: [f.desktopRoot], checkPid: () => true },
    claude: {
      desktopRoots: [f.desktopRoot],
      checkPid: () => true,
      claudeBin: '/fake/claude',
      runner: async ({ args, onStarted }) => {
        dispatchedPrompts.push(args.at(-1));
        onStarted?.({ turnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
        return { ok: true, sessionId: SID_Q, turnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', resultText: '收到选择' };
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
  const catalog = await fetch(`${base}/api/catalog`, { headers: auth }).then(r => r.json());
  const writes = { ...auth, Origin: base, 'Content-Type': 'application/json', 'X-Navigator-Token': catalog.csrfToken };

  const qThread = catalog.threads.find(item => item.id === SID_Q);
  assert.ok(qThread);
  assert.equal(qThread.needsInput, true);

  const hist = await fetch(`${base}/api/tasks/${SID_Q}/history`, { headers: auth }).then(r => r.json());
  assert.equal(hist.asyncQuestions.length, 2);
  assert.equal(hist.asyncQuestions[0].title, '选择哪种实现方案？');
  assert.deepEqual(hist.asyncQuestions[0].options, ['方案 A', '方案 B']);
  assert.equal(hist.asyncQuestions[0].response, null);

  // Unknown question key is rejected cleanly
  const staleRes = await fetch(`${base}/api/tasks/${SID_Q}/questions/${'0'.repeat(64)}/answer`, {
    method: 'POST', headers: writes, body: JSON.stringify({ requestId: randomUUID(), text: '方案 A' }),
  }).then(r => r.json());
  assert.equal(staleRes.status, 'rejected');
  assert.equal(staleRes.code, 'question_changed');

  // Submit answer to question 0
  const ansReqId = randomUUID();
  const ansRes = await fetch(`${base}/api/tasks/${SID_Q}/questions/${hist.asyncQuestions[0].key}/answer`, {
    method: 'POST', headers: writes, body: JSON.stringify({ requestId: ansReqId, text: '方案 A' }),
  }).then(r => r.json());
  assert.equal(ansRes.status, 'accepted');
  assert.equal(ansRes.requestId, ansReqId);
  assert.equal(dispatchedPrompts[0], '关于「方案」：方案 A');

  // Idempotent replay with same requestId returns existing receipt without second dispatch
  const replayRes = await fetch(`${base}/api/tasks/${SID_Q}/questions/${hist.asyncQuestions[0].key}/answer`, {
    method: 'POST', headers: writes, body: JSON.stringify({ requestId: ansReqId, text: '方案 A' }),
  }).then(r => r.json());
  assert.equal(replayRes.status, 'accepted');
  assert.equal(dispatchedPrompts.length, 1);

  // Duplicate answer to same questionKey with a new requestId is blocked (409)
  const dupRes = await fetch(`${base}/api/tasks/${SID_Q}/questions/${hist.asyncQuestions[0].key}/answer`, {
    method: 'POST', headers: writes, body: JSON.stringify({ requestId: randomUUID(), text: '方案 B' }),
  });
  assert.equal(dupRes.status, 409);

  // Receipt endpoint reflects accepted answer, and history attaches response to question 0
  const receipt = await fetch(`${base}/api/tasks/${SID_Q}/messages/${ansReqId}`, { headers: auth }).then(r => r.json());
  assert.equal(receipt.status, 'accepted');
  const histAfter = await fetch(`${base}/api/tasks/${SID_Q}/history`, { headers: auth }).then(r => r.json());
  assert.deepEqual(histAfter.asyncQuestions[0].response, { requestId: ansReqId, status: 'accepted' });
});

test('makeApp(provider=claude) supports image/file uploads, --add-dir attachment sending, envelope stripping, and Claude Desktop pinnedOrder/isStarred', async t => {
  const f = buildFixture(t);
  // Configure pinnedOrder in claude_desktop_config.json and isStarred on local_*.json
  writeFileSync(join(f.desktopRoot, 'claude_desktop_config.json'), JSON.stringify({
    preferences: {
      epitaxyPrefs: {
        'dframe-local-slice': {
          pinnedOrder: ['code:local_busy', 'code:local_idle'],
        },
      },
    },
  }));
  const idleMetaPath = join(f.desktopRoot, 'claude-code-sessions/org-1/profile-1/local_idle.json');
  const idleMeta = JSON.parse(readFileSync(idleMetaPath, 'utf8'));
  idleMeta.isStarred = true;
  writeFileSync(idleMetaPath, JSON.stringify(idleMeta));
  writeFileSync(join(f.desktopRoot, 'claude-code-sessions/org-1/profile-1/local_busy.json'), JSON.stringify({
    sessionId: 'local_busy',
    cliSessionId: SID_BUSY,
    title: '忙会话 · 置顶第一',
    cwd: f.projB,
    isArchived: false,
    isStarred: true,
    createdAt: Date.now() - 8000,
    lastActivityAt: Date.now() - 6000,
  }));

  const runnerCalls = [];
  const app = makeApp({
    provider: 'claude',
    dataDir: f.dataDir,
    claudeHome: f.claudeHome,
    machineId: 'ged-claude',
    claudeSource: { desktopRoots: [f.desktopRoot], checkPid: () => true },
    claude: {
      desktopRoots: [f.desktopRoot],
      checkPid: () => true,
      claudeBin: '/fake/claude',
      runner: async ({ args, onStarted }) => {
        const prompt = args.at(-1);
        runnerCalls.push({ args, prompt });
        const tid = randomUUID();
        onStarted?.({ turnId: tid });
        appendFileSync(join(f.claudeHome, 'projects/proj-a', `${SID_IDLE}.jsonl`), JSON.stringify({
          type: 'user',
          uuid: 'u-att-' + tid,
          promptId: tid,
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: prompt },
        }) + '\n');
        return { ok: true, sessionId: SID_IDLE, turnId: tid, resultText: '已看到附件' };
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
  const catalog = await fetch(`${base}/api/catalog`, { headers: auth }).then(r => r.json());
  const writes = { ...auth, Origin: base, 'Content-Type': 'application/json', 'X-Navigator-Token': catalog.csrfToken };

  // 1. Verify pinnedOrder & isStarred are projected into catalog
  const busyThread = catalog.threads.find(item => item.id === SID_BUSY);
  const idleThread = catalog.threads.find(item => item.id === SID_IDLE);
  assert.equal(busyThread.pinned, true);
  assert.equal(busyThread.codexPinned, true);
  assert.equal(busyThread.pinnedOrder, 0);
  assert.equal(idleThread.pinned, true);
  assert.equal(idleThread.codexPinned, true);
  assert.equal(idleThread.pinnedOrder, 1);

  // 2. Upload a real text file attachment to Claude session
  const uploadId = randomUUID();
  const putRes = await fetch(`${base}/api/tasks/${SID_IDLE}/attachments/${uploadId}?name=notes.txt`, {
    method: 'PUT',
    headers: { ...auth, Origin: base, 'Content-Type': 'text/plain', 'X-Navigator-Token': catalog.csrfToken },
    body: Buffer.from('hello from phone attachment\n'),
  });
  assert.equal(putRes.status, 200);
  const uploaded = await putRes.json();
  assert.equal(uploaded.id, uploadId);
  assert.equal(uploaded.name, 'notes.txt');

  // 3. Send attachment-only message (empty text allowed when attachments present)
  const reqId = randomUUID();
  const sendRes = await fetch(`${base}/api/tasks/${SID_IDLE}/messages`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({ requestId: reqId, text: '', attachments: [uploadId] }),
  }).then(r => r.json());
  assert.equal(sendRes.status, 'accepted');
  assert.equal(runnerCalls.length, 1);
  // Verify --add-dir grants Claude access to the uploaded attachment directory
  const addDirIdx = runnerCalls[0].args.indexOf('--add-dir');
  assert.ok(addDirIdx >= 0, 'Claude CLI must receive --add-dir for uploaded attachment');
  assert.match(runnerCalls[0].prompt, /# Files mentioned by the user:/);
  assert.match(runnerCalls[0].prompt, /## notes\.txt:/);

  // 4. History enriches the echoed message: strips envelope and restores public attachment card
  const hist = await fetch(`${base}/api/tasks/${SID_IDLE}/history`, { headers: auth }).then(r => r.json());
  const echoed = hist.messages.find(m => m.clientMessageId === reqId);
  assert.ok(echoed, 'echoed attachment message must be present in history');
  assert.equal(echoed.text, '');
  assert.equal(echoed.attachments?.length, 1);
  assert.equal(echoed.attachments[0].id, uploadId);
  assert.equal(echoed.attachments[0].name, 'notes.txt');
});

test('makeApp(provider=claude) exposes contextUsage, live runtimeActivity, scheduled automations, and initial-attachment session creation', async t => {
  const f = buildFixture(t);
  // Seed usage + tool activity into SID_IDLE JSONL
  const usageJsonl = join(f.claudeHome, 'projects/proj-a', `${SID_IDLE}.jsonl`);
  appendFileSync(usageJsonl, JSON.stringify({
    type: 'assistant',
    uuid: 'a-usage-1',
    timestamp: new Date().toISOString(),
    requestedModel: 'anthropic/magpie-7786074038[1m]',
    message: {
      id: 'm-usage-1',
      role: 'assistant',
      usage: { input_tokens: 5000, cache_read_input_tokens: 95000, cache_creation_input_tokens: 0, output_tokens: 1000 },
      content: [{ type: 'text', text: '带用量统计的最终回复。' }],
    },
  }) + '\n');

  // Seed a Claude scheduled task bound to local_idle
  const skillFile = join(f.desktopRoot, 'task-prompt.md');
  writeFileSync(skillFile, '---\nname: daily-check\n---\n每天早上巡检项目健康并汇报。\n');
  writeFileSync(join(f.desktopRoot, 'claude-code-sessions/org-1/profile-1/scheduled-tasks.json'), JSON.stringify({
    scheduledTasks: [
      {
        id: 'daily-check',
        displayName: '每日巡检',
        cronExpression: '30 8 * * *',
        enabled: true,
        filePath: skillFile,
        cwd: f.projA,
        notifySessionId: 'local_idle',
      },
    ],
  }));

  const createDispatches = [];
  const app = makeApp({
    provider: 'claude',
    dataDir: f.dataDir,
    claudeHome: f.claudeHome,
    machineId: 'ged-claude',
    claudeSource: { desktopRoots: [f.desktopRoot], checkPid: () => true },
    claude: {
      desktopRoots: [f.desktopRoot],
      checkPid: () => true,
      claudeBin: '/fake/claude',
      runner: async ({ args, onStarted, onActivity }) => {
        const prompt = args.at(-1);
        const sessionIdx = args.indexOf('--session-id');
        const createdSid = sessionIdx >= 0 ? args[sessionIdx + 1] : null;
        createDispatches.push({ args, prompt, createdSid, hasAddDir: args.includes('--add-dir') });
        const tid = randomUUID();
        onStarted?.({ turnId: tid, sessionId: createdSid || SID_IDLE });
        onActivity?.({ type: 'tool_use', toolName: 'Read', toolUseId: 'tu-img', input: { file_path: '/tmp/a.txt' }, at: Date.now() });
        await new Promise(resolve => setTimeout(resolve, 25));
        onActivity?.({ type: 'tool_result', toolUseId: 'tu-img', isError: false, at: Date.now() });
        if (createdSid) {
          writeFileSync(join(f.claudeHome, 'projects/proj-a', `${createdSid}.jsonl`), [
            JSON.stringify({ type: 'user', uuid: 'u-init', promptId: tid, cwd: f.projA, timestamp: new Date().toISOString(), message: { role: 'user', content: prompt } }),
            JSON.stringify({ type: 'assistant', uuid: 'a-init', timestamp: new Date().toISOString(), message: { id: 'm-init', role: 'assistant', content: [{ type: 'text', text: '新会话已读到首条附件。' }] } }),
          ].join('\n') + '\n');
        }
        return { ok: true, sessionId: createdSid || SID_IDLE, turnId: tid, resultText: 'done' };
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
  const catalog = await fetch(`${base}/api/catalog`, { headers: auth }).then(r => r.json());
  const writes = { ...auth, Origin: base, 'Content-Type': 'application/json', 'X-Navigator-Token': catalog.csrfToken };

  // 1. Automations summary on catalog + details endpoint
  const idleRow = catalog.threads.find(item => item.id === SID_IDLE);
  assert.deepEqual(idleRow.automationSummary, { count: 1, activeCount: 1, pausedCount: 0, stale: false });
  const autoDetails = await fetch(`${base}/api/tasks/${SID_IDLE}/automations`, { headers: auth }).then(r => r.json());
  assert.equal(autoDetails.available, true);
  assert.equal(autoDetails.automations.length, 1);
  assert.equal(autoDetails.automations[0].name, '每日巡检');
  assert.equal(autoDetails.automations[0].scheduleLabel, '每天 08:30');
  assert.equal(autoDetails.automations[0].status, 'ACTIVE');
  assert.match(autoDetails.automations[0].prompt, /每天早上巡检项目健康/);

  // 2. Context usage & recordedTurn/runtimeActivity on history
  const hist = await fetch(`${base}/api/tasks/${SID_IDLE}/history`, { headers: auth }).then(r => r.json());
  assert.equal(hist.contextUsage.usedTokens, 101000);
  assert.equal(hist.contextUsage.contextWindow, 1000000);
  assert.equal(hist.contextUsage.percent, 10.1);
  assert.ok(hist.runtimeActivity && hist.runtimeActivity.turnId);
  assert.ok(hist.recordedTurn && hist.recordedTurn.turnId);

  // 3. Create new Claude conversation with initial attachment (attachment-only, empty initialQuery)
  const opts = await fetch(`${base}/api/tasks/create-options`, { headers: auth }).then(r => r.json());
  const locA = opts.locations.find(l => l.cwd === f.projA);
  const createReqId = randomUUID();
  const fileId = randomUUID();
  const payloadBytes = Buffer.from('initial claude file content\n');
  const fileSha = createHash('sha256').update(payloadBytes).digest('hex');

  const createRes = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: writes,
    body: JSON.stringify({
      requestId: createReqId,
      locationId: locA.id,
      initialQuery: '',
      initialAttachmentUploads: [{ id: fileId, name: 'brief.txt', size: payloadBytes.length, mime: 'text/plain', sourceSha256: fileSha }],
    }),
  });
  assert.equal(createRes.status, 200);
  const createdOp = await createRes.json();
  assert.equal(createdOp.status, 'succeeded');
  assert.equal(createdOp.creationStatus, 'created');
  assert.ok(createdOp.threadId);
  assert.ok(createdOp.initialMessage?.requestId);
  assert.equal(createdOp.initialMessage.uploadProgress.total, 1);
  assert.equal(createdOp.initialMessage.uploadProgress.uploaded, 0);

  // Upload the reserved initial attachment -> triggers automatic --session-id dispatch
  const putRes = await fetch(`${base}/api/tasks/${createdOp.threadId}/attachments/${fileId}?name=brief.txt&requestId=${createdOp.initialMessage.requestId}`, {
    method: 'PUT',
    headers: { ...auth, Origin: base, 'Content-Type': 'text/plain', 'X-Navigator-Token': catalog.csrfToken },
    body: payloadBytes,
  });
  assert.equal(putRes.status, 200);

  for (let i = 0; i < 40 && createDispatches.length === 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(createDispatches.length, 1);
  assert.equal(createDispatches[0].createdSid, createdOp.threadId);
  assert.equal(createDispatches[0].hasAddDir, true);
  assert.match(createDispatches[0].prompt, /## brief\.txt:/);

  // Wait for turn completion and verify history restores the clean attachment card
  await new Promise(resolve => setTimeout(resolve, 60));
  const newHist = await fetch(`${base}/api/tasks/${createdOp.threadId}/history`, { headers: auth }).then(r => r.json());
  assert.equal(newHist.messages.some(m => m.attachments?.some(a => a.name === 'brief.txt')), true);
  assert.equal(newHist.messages.some(m => m.text.includes('新会话已读到首条附件。')), true);
});



