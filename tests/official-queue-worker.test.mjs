import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createOfficialQueueRunner } from '../server/official-queue-worker.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('official queue worker reuses one process across calls, exits when idle, and never retries a timed-out call', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pocket-queue-worker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'fake-worker.mjs');
  writeFileSync(script, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const req = JSON.parse(line);
  if (req.hang) return;
  if (req.crash) process.exit(1);
  process.stdout.write(JSON.stringify({ pid: process.pid, op: req.operation, seq: req.seq }) + '\\n');
});
`);

  const runner = createOfficialQueueRunner({
    command: process.execPath,
    scriptPath: script,
    timeoutMs: 300,
    idleMs: 200,
  });
  t.after(() => runner.close());

  const first = await runner({ operation: 'probe', seq: 1 });
  const second = await runner({ operation: 'baseline', seq: 2 });
  assert.equal(first.op, 'probe');
  assert.equal(second.op, 'baseline');
  assert.equal(first.pid, second.pid, 'Consecutive calls should reuse the same warm worker');

  // After idle window expires, the next call spawns a fresh process.
  await new Promise(resolve => setTimeout(resolve, 350));
  const afterIdle = await runner({ operation: 'probe', seq: 3 });
  assert.equal(afterIdle.op, 'probe');
  assert.notEqual(afterIdle.pid, first.pid, 'Idle worker should shut down and respawn on demand');

  // A hung request times out to null without replaying, and kills the wedged worker.
  const timedOut = await runner({ operation: 'add', hang: true });
  assert.equal(timedOut, null);

  // Subsequent request starts a clean process.
  const recovered = await runner({ operation: 'check', seq: 4 });
  assert.equal(recovered.op, 'check');
  assert.notEqual(recovered.pid, afterIdle.pid);

  // Unexpected worker exit resolves cleanly to null and recovers on next request.
  const crashed = await runner({ operation: 'check', crash: true });
  assert.equal(crashed, null);
  const afterCrash = await runner({ operation: 'probe', seq: 5 });
  assert.equal(afterCrash.op, 'probe');
  assert.notEqual(afterCrash.pid, recovered.pid);
});

test('official queue worker preserves multi-byte UTF-8 split across stdout chunks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pocket-queue-utf8-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'utf8-worker.mjs');
  writeFileSync(script, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const req = JSON.parse(line);
  const payload = Buffer.from(JSON.stringify({ pid: process.pid, text: req.text }) + '\\n', 'utf8');
  let offset = 0;
  const pump = () => {
    if (offset >= payload.length) return;
    // Split at 2-byte boundaries so 3-byte Chinese chars and 4-byte emoji cross chunks.
    const end = Math.min(payload.length, offset + 2);
    process.stdout.write(payload.subarray(offset, end));
    offset = end;
    if (offset < payload.length) setTimeout(pump, 2);
  };
  pump();
});
`);

  const runner = createOfficialQueueRunner({
    command: process.execPath,
    scriptPath: script,
    timeoutMs: 2000,
    idleMs: 1000,
  });
  t.after(() => runner.close());

  const expected = '中文排队测试🚀多字节分片校验——保留原文';
  const first = await runner({ operation: 'check', text: expected });
  assert.equal(first.text, expected);
  const second = await runner({ operation: 'check', text: '第二条中文消息' });
  assert.equal(second.text, '第二条中文消息');
  assert.equal(second.pid, first.pid, 'Chunked UTF-8 reply should keep the worker warm');
});

test('official queue worker destroys desynced child on trailing or unsolicited stdout lines to prevent response shift', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pocket-queue-desync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'desync-worker.mjs');
  writeFileSync(script, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const req = JSON.parse(line);
  if (req.mode === 'coalesced') {
    process.stdout.write(
      JSON.stringify({ pid: process.pid, seq: req.seq }) + '\\n' +
      JSON.stringify({ pid: process.pid, seq: 'stale-second-line' }) + '\\n'
    );
    return;
  }
  if (req.mode === 'unsolicited') {
    process.stdout.write(JSON.stringify({ pid: process.pid, seq: req.seq }) + '\\n');
    setTimeout(() => {
      try { process.stdout.write(JSON.stringify({ pid: process.pid, seq: 'late-unsolicited' }) + '\\n'); } catch {}
    }, 15);
    return;
  }
  process.stdout.write(JSON.stringify({ pid: process.pid, seq: req.seq }) + '\\n');
});
`);

  const runner = createOfficialQueueRunner({
    command: process.execPath,
    scriptPath: script,
    timeoutMs: 1000,
    idleMs: 2000,
  });
  t.after(() => runner.close());

  // Case 1: extra second line coalesced in the same stdout chunk.
  const first = await runner({ mode: 'coalesced', seq: 1 });
  assert.equal(first.seq, 1);
  const second = await runner({ mode: 'normal', seq: 2 });
  assert.equal(second.seq, 2, 'Next call must not receive the stale second line');
  assert.notEqual(second.pid, first.pid, 'Coalesced trailing bytes must destroy the desynced worker');

  // Case 2: unsolicited bytes arriving while no request is pending.
  const third = await runner({ mode: 'unsolicited', seq: 3 });
  assert.equal(third.seq, 3);
  assert.equal(third.pid, second.pid);
  await new Promise(resolve => setTimeout(resolve, 60));
  const fourth = await runner({ mode: 'normal', seq: 4 });
  assert.equal(fourth.seq, 4, 'Next call must not receive unsolicited bytes emitted while idle');
  assert.notEqual(fourth.pid, third.pid, 'Unsolicited data while !pending must destroy the worker');
});

test('official queue worker gives Python a 15s idle margin and exits gracefully on stdin EOF without racing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pocket-queue-idle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'idle-worker.mjs');
  const marker = join(dir, 'exit-reason.txt');
  writeFileSync(script, `
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
let reason = 'unknown';
process.on('SIGTERM', () => {
  reason = 'sigterm';
  writeFileSync(${JSON.stringify(marker)}, reason);
  process.exit(0);
});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({
    pid: process.pid,
    seq: req.seq,
    idleSec: process.env.POCKET_QUEUE_WORKER_IDLE_SEC,
  }) + '\\n');
});
rl.on('close', () => {
  reason = 'stdin-eof';
  writeFileSync(${JSON.stringify(marker)}, reason);
  process.exit(0);
});
`);

  const runner = createOfficialQueueRunner({
    command: process.execPath,
    scriptPath: script,
    timeoutMs: 1000,
    idleMs: 200,
  });
  t.after(() => runner.close());

  const first = await runner({ seq: 1 });
  assert.equal(first.idleSec, String(Math.ceil(200 / 1000) + 15));

  // Wait past idleMs (200ms) so Node initiates graceful shutdown via stdin.end() before Python's idle timeout.
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(readFileSync(marker, 'utf8'), 'stdin-eof');

  const second = await runner({ seq: 2 });
  assert.equal(second.seq, 2);
  assert.notEqual(second.pid, first.pid);
});

test('official queue worker safely resolves null and restores idle timer when command() throws', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pocket-queue-cmd-err-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'ok-worker.mjs');
  writeFileSync(script, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ pid: process.pid, seq: req.seq }) + '\\n');
});
`);

  let shouldThrow = false;
  const runner = createOfficialQueueRunner({
    command: () => {
      if (shouldThrow) throw new Error('broken bridge config');
      return process.execPath;
    },
    scriptPath: script,
    timeoutMs: 1000,
    idleMs: 200,
  });
  t.after(() => runner.close());

  const first = await runner({ seq: 1 });
  assert.equal(first.seq, 1);

  shouldThrow = true;
  const failed = await runner({ seq: 2 });
  assert.equal(failed, null);

  // Immediately recovering still works and reuses the warm worker.
  shouldThrow = false;
  const recovered = await runner({ seq: 3 });
  assert.equal(recovered.seq, 3);
  assert.equal(recovered.pid, first.pid);

  // Throwing again must restore scheduleIdle() so the warm child still exits after idleMs.
  shouldThrow = true;
  assert.equal(await runner({ seq: 4 }), null);
  await new Promise(resolve => setTimeout(resolve, 350));
  shouldThrow = false;
  const afterIdle = await runner({ seq: 5 });
  assert.equal(afterIdle.seq, 5);
  assert.notEqual(afterIdle.pid, first.pid, 'Idle timer must be restored after command() throws');
});

test('python official queue helper marks tainted sessions, validates appPath executable, and drops session on SIGTERM', () => {
  const source = String.raw`
import importlib.util, io, json, os, signal, subprocess, sys, tempfile, time
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, 'bin')
spec = importlib.util.spec_from_file_location('official_queue', 'bin/official-queue.py')
q = importlib.util.module_from_spec(spec)
spec.loader.exec_module(q)

# 1. call() sets tainted before write and clears only after full matching response (result or RpcError).
transport = q.OfficialQueue(Path('/synthetic'))
assert transport.tainted is False
observed_during_write = []
def fake_write(frame):
    observed_during_write.append(transport.tainted)
transport.write = fake_write
transport.buffer = json.dumps({'id': 1, 'result': {'data': [], 'nextCursor': None}}).encode() + b'\n'
res = transport.call('thread/queue/list', {'threadId': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'})
assert observed_during_write == [True]
assert res == {'data': [], 'nextCursor': None}
assert transport.tainted is False

# RpcError clears tainted after full parsing.
transport.buffer = json.dumps({'id': 2, 'error': {'code': -32600}}).encode() + b'\n'
try:
    transport.call('thread/queue/list', {'threadId': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'})
    raise AssertionError('expected RpcError')
except q.RpcError:
    assert transport.tainted is False

# Timeout / EOF keeps tainted True.
transport.deadline = 0
transport.buffer = b''
try:
    transport.call('thread/queue/list', {'threadId': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'})
    raise AssertionError('expected Unavailable')
except q.Unavailable:
    assert transport.tainted is True

# is_reusable rejects tainted session and rejects binary mismatch against bundled_cli(load_bridge_config()['appPath']).
with tempfile.TemporaryDirectory() as d:
    home = Path(d)
    (home / 'state_5.sqlite').write_bytes(b'')
    bin_a = home / 'codex-a'
    bin_b = home / 'codex-b'
    bin_a.write_bytes(b'a')
    bin_b.write_bytes(b'b')
    r_fd, w_fd = os.pipe()
    try:
        class DummyProc:
            def __init__(self, stdout):
                self.stdout = stdout
            def poll(self):
                return None
        sess = q.OfficialQueue(home)
        sess.process = DummyProc(os.fdopen(r_fd, 'rb', buffering=0))
        sess.binary = bin_a
        sess.binary_stat = q.stat_identity(bin_a)
        db = os.stat(home / 'state_5.sqlite')
        sess.db_stat = (db.st_dev, db.st_ino)
        orig_cfg, orig_cli = q.load_bridge_config, q.bundled_cli
        try:
            q.load_bridge_config = lambda: {'appPath': '/Applications/Codex.app'}
            q.bundled_cli = lambda app: {'executable': bin_a}
            assert sess.is_reusable(home) is True
            sess.tainted = True
            assert sess.is_reusable(home) is False
            sess.tainted = False
            q.bundled_cli = lambda app: {'executable': bin_b}
            assert sess.is_reusable(home) is False
        finally:
            q.load_bridge_config, q.bundled_cli = orig_cfg, orig_cli
            sess.process.stdout.close()
    finally:
        os.close(w_fd)

# 2. BorrowedSession.__exit__ drops session even when exc_type is None if session.tainted is True.
dropped = []
created = []
class StubSession:
    def __init__(self, home):
        self.home = home
        self.tainted = False
        self.buffer = b''
        self.closed = False
        created.append(self)
    def __enter__(self): return self
    def is_reusable(self, home): return not self.closed and not self.tainted and not self.buffer
    def begin_request(self, timeout=10): pass
    def call(self, method, params):
        if method == 'thread/queue/delete':
            self.tainted = True
            raise q.Unavailable()
        if method == 'thread/queue/list':
            return {'data': [{'id': 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'clientUserMessageId': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'input': [{'type': 'text', 'text': 'hi', 'text_elements': []}]}], 'nextCursor': None}
        return {'data': [], 'nextCursor': None}
    def supports_withdrawal(self): return True
    def close(self):
        self.closed = True
        dropped.append(self)

r_in, w_in = os.pipe()
old_stdin, old_stdout = sys.stdin, sys.stdout
buf_out = io.StringIO()
try:
    with tempfile.TemporaryDirectory() as d:
        req = {
            'operation': 'withdraw',
            'codexHome': d,
            'threadId': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            'requestId': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            'queueId': 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            'text': 'hi',
            'baseline': {'anchors': [], 'atStart': True},
        }
        os.write(w_in, (json.dumps(req) + '\n').encode())
        os.close(w_in)
        w_in = -1
        sys.stdin = os.fdopen(r_in, 'rb', buffering=0)
        r_in = -1
        sys.stdout = buf_out
        q.serve_worker(connect=StubSession, idle_timeout=2.0)
finally:
    sys.stdin, sys.stdout = old_stdin, old_stdout
    if w_in >= 0: os.close(w_in)
    if r_in >= 0: os.close(r_in)

assert len(created) == 1
assert len(dropped) == 1 and created[0].closed is True
assert json.loads(buf_out.getvalue().strip()) == {'state': 'unknown'}

# 3. --worker handles SIGTERM cleanly (exits 0 via SystemExit(0) so finally: drop_session() runs).
worker = subprocess.Popen(
    [sys.executable, 'bin/official-queue.py', '--worker'],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    env={**os.environ, 'POCKET_QUEUE_WORKER_IDLE_SEC': '30'},
)
try:
    time.sleep(0.15)
    worker.send_signal(signal.SIGTERM)
    rc = worker.wait(timeout=3)
    assert rc == 0, f'Expected clean exit 0 on SIGTERM, got {rc}, stderr={worker.stderr.read()!r}'
finally:
    if worker.poll() is None:
        worker.kill()
        worker.wait()
    worker.stdin.close()
    worker.stdout.close()
    worker.stderr.close()
`;
  const proc = spawnSync('python3', ['-c', source], { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.equal(proc.status, 0, proc.stderr || proc.error?.message);
});
