import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readBridgeConfig } from '../server/bridge-config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const exec = promisify(execFile), python = readBridgeConfig().python;
const prefix = `import importlib.util,json,sys\nsys.path.insert(0,${JSON.stringify(root + 'bin')})\n` +
  `spec=importlib.util.spec_from_file_location('bridge',${JSON.stringify(root + 'bin/desktop-bridge.py')})\nm=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\n` +
  `m.time.time=lambda:10.0\ndata=json.loads(sys.argv[1])\n`;
const run = async (state, program = 'print(json.dumps(m.history(data)))') => JSON.parse((await exec(python,
  ['-B', '-c', prefix + program, JSON.stringify(state)], { cwd: root, timeout: 10000, maxBuffer: 1024 * 1024 })).stdout);
const current = (extra = {}) => ({ turnId: 'current-turn', status: 'inProgress', turnStartedAtMs: 1000,
  items: [{ type: 'agentMessage', id: 'visible', phase: 'commentary', text: 'Visible progress', startedAtMs: 4000, completedAtMs: 4500 },
    { type: 'reasoning', id: 'neutral-event', startedAtMs: 8000, completedAtMs: 8200, content: ['PRIVATE_REASONING'] },
    { type: 'mcpToolCall', id: 'active-tool', status: 'inProgress', startedAtMs: 9000, completedAtMs: null,
      arguments: { credential: 'PRIVATE_ARGUMENTS' }, result: { private: 'PRIVATE_RESULT' } }], ...extra });
const state = (turns = [current()], extra = {}) => ({ id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', hostId: 'local',
  resumeState: 'resumed', threadRuntimeStatus: { type: 'active', activeFlags: [] }, requests: [],
  latestModel: 'fixture', latestReasoningEffort: 'ultra', turns, ...extra });

test('real native tool events remain visible as bounded activity while no new message is produced', async () => {
  const result = await run(state());
  assert.deepEqual(result.runtimeActivity, { turnId: 'current-turn', lastEventAt: 9000, lastMessageAt: 4500,
    lastActionAt: 9000, activeOperation: { kind: 'tool', startedAt: 9000 },
    latestAction: { kind: 'tool', state: 'started', at: 9000, label: 'tool' } });
  assert.equal(result.runtime, 'active'); assert.equal(result.latestTurnStatus, 'inProgress'); assert.equal(result.canSend, true);
  assert.deepEqual(result.messages.map(message => message.text), ['Visible progress']);
  assert.equal(JSON.stringify(result.runtimeActivity).includes('PRIVATE'), false);
});

test('activity belongs to the exact latest canonical turn, not an older run or provisional items', async () => {
  const old = { turnId: 'old-turn', status: 'inProgress', turnStartedAtMs: 500, items: [
    { type: 'commandExecution', id: 'old-command', status: 'inProgress', startedAtMs: 9999 } ] };
  const latest = current({ items: [] });
  const canonical = { kind: 'canonical', history: { entitiesByKey: { old, latest },
    islands: [{ entries: [{ value: 'old' }, { value: 'latest' }], newerBoundary: { status: 'exhausted' } }] } };
  const result = await run(state([old], { turnHistory: canonical }));
  assert.deepEqual(result.runtimeActivity, { turnId: 'current-turn', lastEventAt: 1000, lastMessageAt: null, lastActionAt: null, activeOperation: null });
});

test('a returned tool or a terminal turn never becomes a claim that business work is still executing', async () => {
  const items = [
    { type: 'commandExecution', id: 'returned', status: 'completed', startedAtMs: 5000, completedAtMs: 5100, exitCode: 1 },
    { type: 'mcpToolCall', id: 'closed', status: 'inProgress', startedAtMs: 6000, completedAtMs: 6200 },
    { type: 'fileChange', id: 'recorded-closed', status: 'inProgress', startedAtMs: 7000, completedAtMs: null },
  ];
  const result = await run(state([current({ items, completedItemIds: ['recorded-closed'] })]));
  assert.deepEqual(result.runtimeActivity, { turnId: 'current-turn', lastEventAt: 7000, lastMessageAt: null, lastActionAt: 7000, activeOperation: null,
    latestAction: { kind: 'file', state: 'started', at: 7000, label: 'file' } });
  for (const status of ['completed', 'failed', 'interrupted']) {
    const ended = await run(state([current({ status })], { threadRuntimeStatus: { type: 'idle', activeFlags: [] } }));
    assert.equal(ended.runtimeActivity.activeOperation, null); assert.equal(ended.latestTurnStatus, status);
  }
});

test('native completion maps close exact calls while preserving open calls and action timestamps', async () => {
  const items = [
    { type: 'commandExecution', id: 'closed-command', status: 'inProgress', startedAtMs: 2000 },
    { type: 'mcpToolCall', id: 'open-tool', status: 'inProgress', startedAtMs: 3000 },
    { type: 'collabAgentToolCall', id: 'closed-child', status: 'inProgress', startedAtMs: 8000 },
    { type: 'fileChange', id: 'closed-file', status: 'inProgress', startedAtMs: 9000 },
  ];
  const turn = current({ items, completedItemIds: {
    'closed-command': true, 'open-tool': false, 'closed-child': true, 'closed-file': true, 'foreign-id': true,
  } });
  const turnHistory = { kind: 'canonical', history: { entitiesByKey: { latest: turn },
    islands: [{ entries: [{ value: 'latest' }], newerBoundary: { status: 'exhausted' } }] } };
  const result = await run(state([], { turnHistory }));
  assert.deepEqual(result.runtimeActivity, { turnId: 'current-turn', lastEventAt: 9000, lastMessageAt: null,
    lastActionAt: 9000, activeOperation: { kind: 'tool', startedAt: 3000 },
    latestAction: { kind: 'file', state: 'started', at: 9000, label: 'file' } });
  const closed = await run(state([current({ items, completedItemIds: Object.fromEntries(items.map(item => [item.id, true])) })]));
  assert.equal(closed.runtimeActivity.activeOperation, null);
  assert.equal(closed.runtimeActivity.lastActionAt, 9000, 'A completion flag supplies no invented completion time');
});

test('only strict true in a native completion map closes a call; legacy completed ID lists remain supported', async () => {
  const items = [{ type: 'commandExecution', id: 'call', status: 'inProgress', startedAtMs: 5000 }];
  for (const value of [false, 'true', 1, null, [], {}]) {
    const result = await run(state([current({ items, completedItemIds: { call: value, 'foreign-id': true } })]));
    assert.deepEqual(result.runtimeActivity.activeOperation, { kind: 'command', startedAt: 5000 },
      `A ${JSON.stringify(value)} completion value cannot close the exact call`);
  }
  for (const completedItemIds of [{ call: true }, ['call', null, {}, false]]) {
    const result = await run(state([current({ items, completedItemIds })]));
    assert.equal(result.runtimeActivity.activeOperation, null);
    assert.equal(result.runtimeActivity.lastActionAt, 5000);
  }
});

test('open completion-map entries never override terminal item or turn states', async () => {
  const item = { type: 'commandExecution', id: 'call', status: 'inProgress', startedAtMs: 5000 };
  for (const status of ['completed', 'failed', 'interrupted']) {
    const endedItem = await run(state([current({ items: [{ ...item, status }], completedItemIds: { call: false } })]));
    assert.equal(endedItem.runtimeActivity.activeOperation, null);
    const endedTurn = await run(state([current({ items: [item], status, completedItemIds: { call: false } })],
      { threadRuntimeStatus: { type: 'idle', activeFlags: [] } }));
    assert.equal(endedTurn.runtimeActivity.activeOperation, null);
    assert.equal(endedTurn.latestTurnStatus, status);
  }
});

test('the latest real action supersedes an older pending call regardless of item order', async () => {
  const items = [
    { type: 'commandExecution', id: 'old-command', status: 'inProgress', command: 'npm run build', startedAtMs: 2000 },
    { type: 'mcpToolCall', id: 'new-check', status: 'completed', tool: 'check_status', startedAtMs: 8000, completedAtMs: 9000 },
  ];
  for (const ordered of [items, [...items].reverse()]) {
    const result = await run(state([current({ items: ordered })]));
    assert.deepEqual(result.runtimeActivity.latestAction, { kind: 'tool', state: 'completed', at: 9000, label: 'check' });
    assert.deepEqual(result.runtimeActivity.activeOperation, { kind: 'command', startedAt: 2000 });
  }
});

test('equal timestamps prefer visible message updates then call completions over starts', async () => {
  const call = { type: 'commandExecution', id: 'call', status: 'completed', command: 'npm test', startedAtMs: 9000, completedAtMs: 9000 };
  const reply = { type: 'agentMessage', id: 'reply', phase: 'commentary', text: 'Already displayed progress', startedAtMs: 9000 };
  const hidden = { type: 'agentMessage', id: 'hidden', phase: 'analysis', text: 'PRIVATE_REASONING', startedAtMs: 9500 };
  for (const items of [[call, reply, hidden], [reply, hidden, call]]) {
    const result = await run(state([current({ items })]));
    assert.deepEqual(result.runtimeActivity.latestAction, { kind: 'message', state: 'updated', at: 9000, label: 'message', messageId: 'reply' });
    assert.equal(JSON.stringify(result.runtimeActivity).includes('Already displayed progress'), false);
    assert.equal(JSON.stringify(result.runtimeActivity).includes('PRIVATE'), false);
  }
  const start = { type: 'fileChange', id: 'file', status: 'inProgress', startedAtMs: 9000 };
  for (const items of [[call, start], [start, call]]) {
    const result = await run(state([current({ items })]));
    assert.deepEqual(result.runtimeActivity.latestAction, { kind: 'command', state: 'completed', at: 9000, label: 'test' });
  }
});

test('latest actions require real times and completion flags never invent end times', async () => {
  const quiet = await run(state([current({ items: [
    { type: 'reasoning', id: 'thought', startedAtMs: 9500 },
    { type: 'contextCompaction', id: 'compact', startedAtMs: 9600, completedAtMs: 9700 },
    { type: 'agentMessage', id: 'analysis', phase: 'analysis', text: 'PRIVATE_REASONING', startedAtMs: 9800 },
    { type: 'agentMessage', id: 'empty', phase: 'commentary', text: ' ', startedAtMs: 9900 },
    { type: 'mcpToolCall', id: 'untimed', status: 'inProgress', updatedAt: 9999 },
    { type: 'commandExecution', id: 'future', status: 'inProgress', startedAtMs: 11000 },
    { type: 'commandExecution', id: 'before-turn', status: 'inProgress', startedAtMs: 500 },
  ] })]));
  assert.equal(quiet.runtimeActivity.latestAction, undefined);
  const recorded = await run(state([current({ items: [{ type: 'commandExecution', id: 'call', status: 'inProgress', command: 'git status' }],
    commandExecutionStartedAtMsById: { call: 5000, 'foreign-id': 9999 }, completedItemIds: { call: true } })]));
  assert.deepEqual(recorded.runtimeActivity.latestAction, { kind: 'command', state: 'started', at: 5000, label: 'git-status' });
  assert.equal(recorded.runtimeActivity.activeOperation, null);
  const later = await run(state([current({ items: [] })]), 'm.time.time=lambda:100.0\nprint(json.dumps(m.history(data)))');
  assert.equal(later.runtimeActivity.latestAction, undefined);
});

test('safe action labels recognize only simple commands and exact known tool names', async () => {
  const commands = [
    ['/usr/local/bin/npm run build', 'build'], ['npm test', 'test'], ['node --test tests/fixture.mjs', 'test'],
    ['npm run test:browser', 'test'], ['npm ci', 'install'], ['pnpm install', 'install'],
    ['cat /private/PRIVATE_FILE', 'read'], ['rg PRIVATE_QUERY /private/PRIVATE_DIR', 'search'], ['ps aux', 'check'],
    ['git status --short', 'git-status'], ['git commit -m PRIVATE_SUBJECT', 'git-commit'], ['git push origin main', 'git-publish'],
    ['npm run build && cat PRIVATE_FILE', 'command'], ['bash -c "npm run build"', 'build'],
    ['npm run build; curl https://PRIVATE_URL', 'command'], ['npm run build $(PRIVATE_SUBSTITUTION)', 'command'],
    ["sed -i 's/old/new/' PRIVATE_FILE", 'command'],
    ['cat --help', 'command'], ['git commit --help', 'command'], ['npm run build --help', 'command'],
    ['git push --dry-run', 'command'], ['npm ci --dry-run', 'command'], ['npm --version', 'command'],
    ['node -e "PRIVATE_JS"', 'command'], ['PRIVATE_EXECUTABLE PRIVATE_TOKEN', 'command'], ['npm run PRIVATE_SCRIPT', 'command'],
    ['npm run "build', 'command'], ['npm run build\nPRIVATE_SECOND_COMMAND', 'command'], [null, 'command'], [[], 'command'],
  ];
  const tools = [['search', 'search'], ['read_file', 'read'], ['check_status', 'check'], ['build', 'build'],
    ['run_tests', 'test'], ['render_pdf', 'render'], ['exec', 'tool'], ['PRIVATE_TOOL_NAME', 'tool'], ['search PRIVATE_TOKEN', 'tool'], [null, 'tool']];
  const result = await run({ commands, tools }, 'from runtime_activity import command_label, tool_label\n' +
    'print(json.dumps({"commands":[command_label(value) for value,_ in data["commands"]],"tools":[tool_label(value) for value,_ in data["tools"]]}))');
  assert.deepEqual(result.commands, commands.map(([, label]) => label));
  assert.deepEqual(result.tools, tools.map(([, label]) => label));
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
});

test('Git preview flags stay generic while commit no-verify remains a real commit category', async () => {
  const commands = [
    ['git push -n origin main', 'command'], ['/usr/bin/git push -n PRIVATE_REMOTE PRIVATE_BRANCH', 'command'],
    ['git commit --short', 'command'], ['git commit --porcelain', 'command'], ['git commit --long', 'command'],
    ['git commit -n -m PRIVATE_SUBJECT', 'git-commit'], ['git status --short', 'git-status'],
  ];
  const result = await run(commands, 'from runtime_activity import command_label\n' +
    'print(json.dumps([command_label(value) for value,_ in data]))');
  assert.deepEqual(result, commands.map(([, label]) => label));
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
});

test('Git preview flag families and unknown options stay generic instead of guessing an execution', async () => {
  const commands = [
    ['git push -nv origin main', 'command'], ['git push -vn origin main', 'command'], ['git push -qn origin main', 'command'],
    ['git push --dry-r origin main', 'command'], ['git commit --dry-r', 'command'],
    ['git commit --porc', 'command'], ['git commit --sh', 'command'], ['git commit --lo', 'command'],
    ['git push --PRIVATE_OPTION PRIVATE_REMOTE', 'command'], ['git commit --PRIVATE_OPTION', 'command'],
    ['git push -u origin main', 'git-publish'], ['git commit -a -n -m PRIVATE_SUBJECT', 'git-commit'],
    ['npm run build --dry-r', 'build'],
  ];
  const result = await run(commands, 'from runtime_activity import command_label\n' +
    'print(json.dumps([command_label(value) for value,_ in data]))');
  assert.deepEqual(result, commands.map(([, label]) => label));
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
});

test('one known shell wrapper can describe a simple inner command without interpreting complex scripts', async () => {
  const commands = [
    ["/bin/zsh -lc 'npm run build'", 'build'], ["/bin/bash -c 'node --test tests/fixture.mjs'", 'test'],
    ["sh -c 'git status --short'", 'git-status'], ["/bin/zsh -lc 'git push -nv origin main'", 'command'],
    ["/bin/zsh -lc 'npm run build && PRIVATE_COMMAND'", 'command'], ["/bin/zsh -lc 'npm run build $(PRIVATE_COMMAND)'", 'command'],
    ["/bin/zsh -lc 'npm run build\nPRIVATE_COMMAND'", 'command'], ["/bin/zsh -lc 'npm run build' PRIVATE_ARG", 'command'],
    ["/private/zsh -lc 'npm run build'", 'command'], ["bash -c \"zsh -c 'npm run build'\"", 'command'],
  ];
  const result = await run(commands, 'from runtime_activity import command_label\n' +
    'print(json.dumps([command_label(value) for value,_ in data]))');
  assert.deepEqual(result, commands.map(([, label]) => label));
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
});

test('subagent activities are timestamped updates without inferring a call start or completion', async () => {
  for (const kind of ['started', 'completed']) {
    const result = await run(state([current({ items: [{ type: 'subAgentActivity', id: 'event', kind,
      agentThreadId: 'never-query-child', startedAtMs: 6000 }] })]));
    assert.deepEqual(result.runtimeActivity.latestAction, { kind: 'delegation', state: 'updated', at: 6000, label: 'delegation' });
    assert.equal(result.runtimeActivity.activeOperation, null);
  }
});

test('a declined or interrupted call with a real end time is an update rather than successful completion', async () => {
  for (const status of ['declined', 'interrupted']) {
    const result = await run(state([current({ items: [{ type: 'commandExecution', id: 'call', command: 'npm run build',
      status, startedAtMs: 6000, completedAtMs: 7000 }] })]));
    assert.deepEqual(result.runtimeActivity.latestAction, { kind: 'command', state: 'updated', at: 7000, label: 'build' });
    assert.equal(result.runtimeActivity.activeOperation, null);
  }
});

test('latest action states and labels expose no command tool arguments paths outputs or reasoning', async () => {
  for (const [type, label] of [['commandExecution', 'command'], ['mcpToolCall', 'tool'], ['fileChange', 'file'], ['collabAgentToolCall', 'delegation']]) {
    const result = await run(state([current({ items: [{ type, id: 'call', status: 'failed', startedAtMs: 6000, completedAtMs: 7000,
      command: 'PRIVATE_COMMAND', tool: 'PRIVATE_TOOL', arguments: { token: 'PRIVATE_TOKEN' }, paths: ['/PRIVATE_PATH'],
      result: 'PRIVATE_RESULT', output: 'PRIVATE_OUTPUT', reasoning: 'PRIVATE_REASONING' }] })]));
    assert.deepEqual(result.runtimeActivity.latestAction, { kind: label, state: 'failed', at: 7000, label });
    assert.equal(JSON.stringify(result.runtimeActivity).includes('PRIVATE'), false);
  }
});

test('unknown items, unsafe timestamps and navigation recency cannot invent activity', async () => {
  const items = [
    { type: 'futureOperation', id: 'unknown', startedAtMs: 9999, completedAtMs: 9999 },
    { type: 'commandExecution', id: 'invalid-string', status: 'inProgress', startedAtMs: '9000' },
    { type: 'commandExecution', id: 'invalid-boolean', status: 'inProgress', startedAtMs: true },
    { type: 'commandExecution', id: 'future', status: 'inProgress', startedAtMs: 11000 },
    { type: 'commandExecution', id: 'before-turn', status: 'inProgress', startedAtMs: 500 },
    { type: 'userMessage', id: 'steering', startedAtMs: 9500, content: [{ type: 'text', text: 'Follow-up' }] },
  ];
  const result = await run(state([current({ items })], { updatedAt: 9999, recencyAt: 9999 }));
  assert.deepEqual(result.runtimeActivity, { turnId: 'current-turn', lastEventAt: 1000, lastMessageAt: null, lastActionAt: null, activeOperation: null });
});

test('matched native timestamp maps are real activity; analysis and foreign IDs do not become visible messages', async () => {
  const turn = current({ items: [
    { type: 'agentMessage', id: 'visible', phase: 'commentary', text: 'Visible progress' },
    { type: 'agentMessage', id: 'hidden', phase: 'analysis', text: 'PRIVATE_ANALYSIS', startedAtMs: 7000 },
    { type: 'commandExecution', id: 'active-command', status: 'inProgress' },
  ], aeonAssistantMessageStartedAtMsById: { visible: 3000, 'foreign-id': 9999 },
  agentMessageCompletedAtMsById: { visible: 3500, 'foreign-id': 9999 },
  commandExecutionStartedAtMsById: { 'active-command': 8000, 'foreign-id': 9999 } });
  const result = await run(state([turn]));
  assert.deepEqual(result.runtimeActivity, { turnId: 'current-turn', lastEventAt: 8000, lastMessageAt: 3500,
    lastActionAt: 8000, activeOperation: { kind: 'command', startedAt: 8000 },
    latestAction: { kind: 'command', state: 'started', at: 8000, label: 'command' } });
  assert.deepEqual(result.messages.map(message => message.text), ['Visible progress']);
});

test('operation kinds are allowlisted and polling alone never changes activity metadata', async () => {
  const items = [
    { type: 'commandExecution', id: 'command', status: 'inProgress', startedAtMs: 2000 },
    { type: 'fileChange', id: 'file', status: 'inProgress', startedAtMs: 3000 },
    { type: 'collabAgentToolCall', id: 'child', status: 'inProgress', startedAtMs: 4000 },
  ];
  const result = await run(state([current({ items })]));
  assert.equal(result.runtimeActivity.activeOperation.kind, 'delegation');
  const later = await run(state([current({ items })]), 'm.time.time=lambda:100.0\nprint(json.dumps(m.history(data)))');
  assert.deepEqual(later.runtimeActivity, result.runtimeActivity);
  assert.notEqual(later.turnTiming.observedAt, result.turnTiming.observedAt);
});

test('malformed optional metadata cannot break otherwise readable history', async () => {
  const items = [null, [], { type: ['mcpToolCall'], startedAtMs: 9999 }, { type: { private: 'commandExecution' }, startedAtMs: 9999 }];
  // Exercise only the optional projection: a corrupt native item may also be
  // rejected by the independent message contracts before the projector runs.
  const result = await run(current({ items, completedItemIds: [[], {}, false] }),
    'from runtime_activity import runtime_activity\nprint(json.dumps(runtime_activity(data,10000)))');
  assert.deepEqual(result, { turnId: 'current-turn', lastEventAt: 1000, lastMessageAt: null, lastActionAt: null, activeOperation: null });
});

test('an oversized optional item timestamp cannot break visible native history', async () => {
  const result = await run(state(), 'data["turns"][0]["items"][-1]["startedAtMs"]=10**1000\nprint(json.dumps(m.history(data)))');
  assert.ok(result.messages.some(message => message.text === 'Visible progress'));
  assert.equal(result.runtimeActivity.lastEventAt, 8200);
  assert.equal(result.runtimeActivity.lastActionAt, 4500);
  assert.equal(result.runtimeActivity.activeOperation, null);
  assert.equal(result.runtime, 'active');
});

test('fresh reasoning analysis token and compaction events cannot renew the last concrete action', async () => {
  const first = current({ items: [{ type: 'commandExecution', id: 'call', status: 'completed', startedAtMs: 2000, completedAtMs: 2100 }] });
  const before = await run(state([first]));
  const later = await run(state([current({ items: [...first.items,
    { type: 'reasoning', id: 'thought-one', startedAtMs: 6000, completedAtMs: 7000 },
    { type: 'reasoning', id: 'thought-two', startedAtMs: 8000, completedAtMs: 9000 },
    { type: 'agentMessage', id: 'analysis', phase: 'analysis', text: 'Synthetic nonvisible fixture', startedAtMs: 9500 },
    { type: 'contextCompaction', id: 'compact', startedAtMs: 9600, completedAtMs: 9700 },
    { type: 'tokenCount', id: 'tokens', startedAtMs: 9900 },
  ] })]));
  assert.equal(before.runtimeActivity.lastActionAt, 2100);
  assert.equal(later.runtimeActivity.lastActionAt, 2100);
  assert.equal(later.runtimeActivity.lastEventAt, 9700, 'Legacy event age continues to include thought and compaction');
  assert.equal(later.runtimeActivity.lastMessageAt, null);
  assert.equal(later.runtimeActivity.activeOperation, null);
});

test('a turn beginning without a visible message or timed action does not invent an action timestamp', async () => {
  for (const items of [[], [{ type: 'reasoning', id: 'thought', startedAtMs: 9000 }],
    [{ type: 'agentMessage', id: 'empty', phase: 'commentary', text: '   ', startedAtMs: 9000 }],
    [{ type: 'mcpToolCall', id: 'untimed', status: 'inProgress' }],
    [{ type: 'subAgentActivity', id: 'child', agentThreadId: 'do-not-query', kind: 'spawn' }]]) {
    const result = await run(state([current({ items })]));
    assert.equal(result.runtimeActivity.lastActionAt, null);
    assert.equal(result.runtimeActivity.activeOperation, null);
    assert.equal(result.runtime, 'active');
  }
});

test('real action starts returns and visible reply times count without implying productive success', async () => {
  for (const type of ['commandExecution', 'mcpToolCall', 'fileChange', 'collabAgentToolCall', 'subAgentActivity']) {
    const started = await run(state([current({ items: [{ type, id: 'one', status: 'inProgress', startedAtMs: 3000 }] })]));
    assert.equal(started.runtimeActivity.lastActionAt, 3000);
    const returned = await run(state([current({ items: [{ type, id: 'one', status: 'failed', startedAtMs: 3000, completedAtMs: 7000 }] })]));
    assert.equal(returned.runtimeActivity.lastActionAt, 7000);
    assert.equal(returned.runtimeActivity.activeOperation, null, 'A returned call is neither still active nor proof of business success');
  }
  const visible = await run(state([current({ items: [{ type: 'agentMessage', id: 'reply', phase: 'commentary', text: 'Visible reply', startedAtMs: 3500, completedAtMs: 4500 }] })]));
  assert.equal(visible.runtimeActivity.lastActionAt, 4500);
  assert.equal(visible.runtimeActivity.lastMessageAt, 4500);
});

test('action time ignores scalar-invalid future pre-turn and unrecognized timing fields', async () => {
  const result = await run(state([current({ items: [
    { type: 'mcpToolCall', id: 'bool', startedAtMs: true },
    { type: 'mcpToolCall', id: 'string', startedAtMs: '9999' },
    { type: 'mcpToolCall', id: 'array', startedAtMs: [9999] },
    { type: 'mcpToolCall', id: 'object', completedAtMs: { now: 9999 } },
    { type: 'mcpToolCall', id: 'negative', startedAtMs: -1 },
    { type: 'mcpToolCall', id: 'previous', startedAtMs: 900 },
    { type: 'mcpToolCall', id: 'future', completedAtMs: 11000 },
    { type: 'mcpToolCall', id: 'refresh', updatedAt: 9999, timestamp: 9999, checkedAt: 9999 },
    { type: 'reasoning', id: 'thought', startedAtMs: 9000 },
  ], updatedAt: 9999, checkedAt: 9999, recencyAt: 9999 })]));
  assert.equal(result.runtimeActivity.lastActionAt, null);
  assert.equal(result.runtimeActivity.lastEventAt, 9000);
  const numerics = await run(current({ items: [] }), 'from runtime_activity import runtime_activity\n' +
    'for value in [float("nan"),float("inf"),-float("inf"),10**1000]:\n' +
    ' data["items"].append({"type":"mcpToolCall","id":"invalid","startedAtMs":value,"completedAtMs":value})\n' +
    'print(json.dumps(runtime_activity(data,10000)))');
  assert.equal(numerics.lastActionAt, null);
  assert.equal(numerics.lastEventAt, 1000);
});

test('reading the same timed action only advances observation time and retains every legacy field', async () => {
  const data = state([current({ items: [{ type: 'commandExecution', id: 'operation', status: 'inProgress', startedAtMs: 5000 }] })]);
  const first = await run(data), later = await run(data, 'm.time.time=lambda:100.0\nprint(json.dumps(m.history(data)))');
  assert.deepEqual(later.runtimeActivity, first.runtimeActivity);
  assert.equal(later.runtimeActivity.lastActionAt, 5000);
  const { lastActionAt: _newField, latestAction, ...legacy } = later.runtimeActivity;
  assert.deepEqual(latestAction, { kind: 'command', state: 'started', at: 5000, label: 'command' });
  assert.deepEqual(legacy, { turnId: 'current-turn', lastEventAt: 5000, lastMessageAt: null,
    activeOperation: { kind: 'command', startedAt: 5000 } });
  assert.notEqual(first.turnTiming.observedAt, later.turnTiming.observedAt);
});

test('malformed turn and observer scalars return unknown rather than inventing an action or throwing', async () => {
  const value = await run(current(), 'from runtime_activity import runtime_activity\n' +
    'values=[None,False,"10000",[],{},-1,float("nan"),float("inf"),10**1000]\n' +
    'result={"observed":[runtime_activity(data,value) for value in values]}\n' +
    'result["turn"]=[runtime_activity(value,10000) for value in [None,False,[],"turn",{},dict(data,turnId=True),dict(data,status="future")]]\n' +
    'print(json.dumps(result))');
  assert.ok(value.observed.every(result => result === null));
  assert.ok(value.turn.every(result => result === null));
});
