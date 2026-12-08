import { spawn } from 'node:child_process';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * On-demand sequential worker for bin/official-queue.py --worker.
 * Keeps one verified app-server session warm across consecutive probe/baseline/add/check
 * calls and shuts down cleanly after an idle window. Never retries an in-flight call.
 */
export function createOfficialQueueRunner({
  command,
  scriptPath,
  timeoutMs = 20000,
  idleMs = 45000,
}) {
  let child = null;
  let activeCommand = null;
  let idleTimer = null;
  let closed = false;
  let queue = Promise.resolve();
  let pending = null;
  let stdoutBuf = '';

  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const destroyChild = (target = child) => {
    clearIdle();
    if (!target) return;
    if (target === child) {
      child = null;
      activeCommand = null;
      stdoutBuf = '';
    }
    try { target.stdin?.end(); } catch { /* ignore */ }
    try { target.kill('SIGTERM'); } catch { /* ignore */ }
    const killTimer = setTimeout(() => {
      try { target.kill('SIGKILL'); } catch { /* ignore */ }
    }, 500);
    killTimer.unref?.();
    target.once('close', () => clearTimeout(killTimer));
  };

  const scheduleIdle = () => {
    clearIdle();
    if (!child || pending || closed) return;
    idleTimer = setTimeout(() => destroyChild(), idleMs);
    idleTimer.unref?.();
  };

  const settlePending = value => {
    const current = pending;
    if (!current) return;
    pending = null;
    clearTimeout(current.timer);
    current.resolve(value);
    scheduleIdle();
  };

  const ensureChild = resolvedCommand => {
    if (child && activeCommand === resolvedCommand && child.exitCode === null && !child.killed) {
      return child;
    }
    destroyChild();
    const idleSec = String(Math.max(1, Math.ceil(idleMs / 1000)));
    const next = spawn(resolvedCommand, [scriptPath, '--worker'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, POCKET_QUEUE_WORKER_IDLE_SEC: idleSec },
    });
    next.unref?.();
    child = next;
    activeCommand = resolvedCommand;
    stdoutBuf = '';

    next.stdout.on('data', chunk => {
      if (next !== child) return;
      stdoutBuf += chunk.toString('utf8');
      if (Buffer.byteLength(stdoutBuf, 'utf8') > MAX_RESPONSE_BYTES) {
        destroyChild(next);
        settlePending(null);
        return;
      }
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) return;
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      let parsed = null;
      try { parsed = JSON.parse(line); } catch { destroyChild(next); }
      settlePending(parsed);
    });

    next.stdin.on('error', () => {
      if (next === child) {
        destroyChild(next);
        settlePending(null);
      }
    });

    next.on('error', () => {
      if (next === child) {
        destroyChild(next);
        settlePending(null);
      }
    });

    next.on('close', () => {
      if (next === child) {
        clearIdle();
        child = null;
        activeCommand = null;
        stdoutBuf = '';
        settlePending(null);
      }
    });

    return next;
  };

  const executeOne = payload => new Promise(resolve => {
    if (closed) return resolve(null);
    clearIdle();
    const resolvedCommand = typeof command === 'function' ? command() : command;
    let proc;
    try {
      proc = ensureChild(resolvedCommand);
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => {
      destroyChild(proc);
      settlePending(null);
    }, timeoutMs);
    timer.unref?.();
    pending = { resolve, timer };
    try {
      proc.stdin.write(JSON.stringify(payload) + '\n');
    } catch {
      destroyChild(proc);
      settlePending(null);
    }
  });

  const onExit = () => destroyChild();
  process.once('exit', onExit);

  const run = payload => {
    const task = queue.then(() => executeOne(payload), () => executeOne(payload));
    queue = task.catch(() => {});
    return task;
  };

  run.close = () => {
    closed = true;
    process.removeListener('exit', onExit);
    destroyChild();
    settlePending(null);
  };

  return run;
}
