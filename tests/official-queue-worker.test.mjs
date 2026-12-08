import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfficialQueueRunner } from '../server/official-queue-worker.mjs';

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
