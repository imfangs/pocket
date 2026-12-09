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
  const useProcessGroup = process.platform !== 'win32';
  let child = null;
  let activeCommand = null;
  let idleTimer = null;
  let closed = false;
  let queue = Promise.resolve();
  let pending = null;
  let stdoutBuf = Buffer.alloc(0);

  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const signalTarget = (target, signal) => {
    if (useProcessGroup && typeof target.pid === 'number' && target.pid > 0) {
      try {
        process.kill(-target.pid, signal);
        return;
      } catch {
        // Fall through to direct child signal if process group is already gone.
      }
    }
    try { target.kill(signal); } catch { /* ignore */ }
  };

  const armKillFallback = (target, delayMs = 2000) => {
    const killTimer = setTimeout(() => {
      signalTarget(target, 'SIGKILL');
    }, delayMs);
    killTimer.unref?.();
    target.once('close', () => clearTimeout(killTimer));
    return killTimer;
  };

  const destroyChild = (target = child, { graceful = false } = {}) => {
    clearIdle();
    if (!target) return;
    if (target === child) {
      child = null;
      activeCommand = null;
      stdoutBuf = Buffer.alloc(0);
    }
    try { target.stdin?.end(); } catch { /* ignore */ }
    if (graceful) {
      if (target.exitCode !== null || target.signalCode !== null) return;
      let killTimer = null;
      const termTimer = setTimeout(() => {
        signalTarget(target, 'SIGTERM');
        killTimer = armKillFallback(target, 2000);
      }, 500);
      termTimer.unref?.();
      target.once('close', () => {
        clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
      });
      return;
    }
    signalTarget(target, 'SIGTERM');
    if (target.exitCode === null && target.signalCode === null) {
      armKillFallback(target, 2000);
    }
  };

  const scheduleIdle = () => {
    clearIdle();
    if (!child || pending || closed) return;
    idleTimer = setTimeout(() => destroyChild(child, { graceful: true }), idleMs);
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
    if (
      child &&
      activeCommand === resolvedCommand &&
      child.exitCode === null &&
      child.signalCode === null &&
      !child.killed &&
      child.stdin &&
      !child.stdin.destroyed &&
      child.stdin.writable
    ) {
      return child;
    }
    destroyChild();
    const idleSec = String(Math.ceil(idleMs / 1000) + 15);
    const next = spawn(resolvedCommand, [scriptPath, '--worker'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: useProcessGroup,
      env: { ...process.env, POCKET_QUEUE_WORKER_IDLE_SEC: idleSec },
    });
    next.unref?.();
    child = next;
    activeCommand = resolvedCommand;
    stdoutBuf = Buffer.alloc(0);

    next.stdout.on('data', chunk => {
      if (next !== child) return;
      if (!pending) {
        destroyChild(next);
        return;
      }
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBuf.length + part.length > MAX_RESPONSE_BYTES) {
        destroyChild(next);
        settlePending(null);
        return;
      }
      stdoutBuf = stdoutBuf.length ? Buffer.concat([stdoutBuf, part]) : part;
      const nl = stdoutBuf.indexOf(0x0a);
      if (nl === -1) return;
      const line = stdoutBuf.subarray(0, nl).toString('utf8');
      const rest = stdoutBuf.subarray(nl + 1);
      stdoutBuf = Buffer.alloc(0);
      let parsed = null;
      let desynced = rest.length > 0;
      try {
        parsed = JSON.parse(line);
      } catch {
        desynced = true;
      }
      if (desynced) destroyChild(next);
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
        stdoutBuf = Buffer.alloc(0);
        settlePending(null);
      }
    });

    return next;
  };

  const executeOne = payload => new Promise(resolve => {
    if (closed) return resolve(null);
    clearIdle();
    let proc;
    try {
      const resolvedCommand = typeof command === 'function' ? command() : command;
      proc = ensureChild(resolvedCommand);
    } catch {
      scheduleIdle();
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
