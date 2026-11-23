export const appLoadTimeoutMs = 20000;

// This deadline owns only the first module load. An already mounted App and
// its input owners never participate in startup recovery or automatic reload.
export function withAppLoadDeadline<T>(load: () => Promise<T>, options: {
  timeoutMs?: number; setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout;
} = {}): Promise<T> {
  const setTimer = options.setTimer ?? setTimeout, clearTimer = options.clearTimer ?? clearTimeout;
  const timeoutMs = options.timeoutMs ?? appLoadTimeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("Invalid app load deadline");
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimer(() => {
      if (settled) return;
      settled = true;
      reject(new DOMException("Pocket loading timed out", "TimeoutError"));
    }, timeoutMs);
    Promise.resolve().then(load).then(value => {
      if (settled) return;
      settled = true; clearTimer(timer); resolve(value);
    }, error => {
      if (settled) return;
      settled = true; clearTimer(timer); reject(error);
    });
  });
}
