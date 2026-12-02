import { persistQueueFingerprint, unconfirmedQueueRequests } from "./queueRequestIdentity.ts";

const sharedPrefix = "pocket.codex-queue.receipt.v1:";
const logoutPrefix = "pocket.codex-queue.logout.v1:";
const sessionPrefix = "pocket.codex-queue.pending.v1.";
const localLogouts = new Map<string, string>();
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const plainHash = /^[a-f\d]{64}$/;
const attachmentHash = /^[a-f\d]{64}\.[a-f\d]{64}$/;
export const queueReceiptTtlMs = 24 * 60 * 60 * 1000;

type Browser = Pick<Window, "localStorage" | "sessionStorage" | "addEventListener" | "removeEventListener">;
const currentBrowser = () => typeof window === "undefined" ? undefined : window;
function storage(browser: Browser | undefined, name: "localStorage" | "sessionStorage") {
  try { return browser?.[name] ?? null; } catch { return null; }
}
function keys(store: Storage | null, prefix: string) {
  const found: string[] = [];
  if (store) for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key?.startsWith(prefix)) found.push(key);
  }
  return found;
}
function generation(store: Storage | null, machine: string) {
  try { return store?.getItem(logoutPrefix + machine) ?? ""; } catch { return ""; }
}
function clearSessionText(session: Storage | null, machine: string) {
  for (const key of keys(session, sharedPrefix + machine + ":")) session?.removeItem(key);
  for (const key of keys(session, sessionPrefix + machine + ":")) {
    for (const [id, hash] of unconfirmedQueueRequests(key, session)) {
      if (plainHash.test(hash)) persistQueueFingerprint(key, id, undefined, session);
    }
  }
}

export function clearQueueReceiptJournal(machine: string | null, browser: Browser | undefined = currentBrowser()) {
  if (!machine || !/^[a-z][a-z0-9-]{0,31}$/.test(machine)) return;
  const shared = storage(browser, "localStorage"), session = storage(browser, "sessionStorage");
  // The generation in each key fences old views even when a completed logout
  // races a late write. Session storage covers a browser which forbids local writes.
  const next = globalThis.crypto?.randomUUID?.() ?? String(Date.now()) + Math.random(), key = logoutPrefix + machine;
  localLogouts.set(machine, next);
  let marked = false;
  try {
    shared?.setItem(key, next);
    marked = !!shared;
  } catch { /* A full store may accept the marker after cleanup. */ }
  try {
    const prefix = sharedPrefix + machine + ":";
    for (const id of keys(shared, prefix)) {
      // A new login can already use the new generation in another tab.
      if (!marked || !id.startsWith(prefix + generation(shared, machine) + ":")) shared?.removeItem(id);
    }
    if (shared && !marked) shared.setItem(key, next);
  } catch { /* Browser storage may be disabled. */ }
  try {
    clearSessionText(session, machine);
    session?.setItem(key, next);
  } catch { /* Tab storage is optional. */ }
}

function decode(raw: string | null, now: number) {
  if (!raw) return null;
  const separator = raw.indexOf(":");
  const recorded = Number(raw.slice(0, separator)), hash = raw.slice(separator + 1);
  return separator > 0 && Number.isSafeInteger(recorded) && recorded > 0 && recorded <= now &&
    now - recorded < queueReceiptTtlMs && plainHash.test(hash) ? hash : null;
}

/** The authenticated catalog supplies trustedReadingScope. Draft contents stay in their tab. */
export function createQueueReceiptJournal(runScope: string, trustedReadingScope?: string, browser: Browser | undefined = currentBrowser()) {
  const first = runScope.indexOf(":"), last = runScope.lastIndexOf(":");
  const machine = runScope.slice(0, first), threadId = runScope.slice(last + 1);
  const source = runScope.slice(first + 1, last);
  const validScope = first > 0 && last > first && /^[a-z][a-z0-9-]{0,31}$/.test(machine) && uuid.test(threadId);
  const trusted = validScope && !!trustedReadingScope && trustedReadingScope === source && source.length <= 512 &&
    !["unscoped", "unknown", "pending"].includes(source);
  const tabOnly = validScope && source === "unscoped" && !trustedReadingScope;
  const local = storage(browser, "localStorage"), session = storage(browser, "sessionStorage");
  const shared = trusted ? local : null, recover = trusted || tabOnly;
  const sessionKey = sessionPrefix + runScope, logoutKey = logoutPrefix + machine;
  const epoch = () => generation(local, machine) || generation(session, machine);
  const initialGeneration = epoch(), initialLocalLogout = localLogouts.get(machine);
  const machinePrefix = sharedPrefix + machine + ":";
  const prefix = machinePrefix + initialGeneration + ":" + JSON.stringify([source, threadId]) + ":";
  const current = () => epoch() === initialGeneration && localLogouts.get(machine) === initialLocalLogout;
  const volatile = new Map<string, { hash: string; at: number }>();
  // The old session journal had no timestamps. After a logout, ignore a cloned or dormant
  // tab's old plaintext identities before migration; attachments keep their existing behavior.
  try {
    if (recover && initialGeneration && session?.getItem(logoutKey) !== initialGeneration) {
      clearSessionText(session, machine);
      session?.setItem(logoutKey, initialGeneration);
    }
  } catch { /* Cross-tab storage remains independent of session storage. */ }

  const write = (target: Storage | null, id: string, hash: string) => {
    if (!target || !current()) return "unavailable";
    try {
      const key = prefix + id, now = Date.now(), saved = decode(target.getItem(key), now);
      if (!saved) target.setItem(key, String(now) + ":" + hash);
      if (!current()) { target.removeItem(key); return "unavailable"; }
      return !saved || saved === hash ? "saved" : "conflict";
    } catch { return "unavailable"; }
  };
  const read = () => {
    if (!current()) { volatile.clear(); return new Map<string, string>(); }
    const values = unconfirmedQueueRequests(sessionKey, session);
    for (const [id, hash] of values) {
      if (!plainHash.test(hash)) continue;
      if (!recover) { values.delete(id); continue; }
      const sharedResult = write(shared, id, hash);
      if (sharedResult !== "unavailable" || write(session, id, hash) !== "unavailable")
        persistQueueFingerprint(sessionKey, id, undefined, session);
    }
    if (!current()) { volatile.clear(); return new Map<string, string>(); }
    const now = Date.now();
    for (const [id, entry] of volatile) {
      if (now - entry.at >= queueReceiptTtlMs) volatile.delete(id);
      else values.set(id, entry.hash);
    }
    if (!recover) return values;
    for (const target of [session, shared]) {
      if (!target) continue;
      try {
        for (const key of keys(target, machinePrefix)) {
          const raw = target.getItem(key), hash = decode(raw, now);
          if (!hash) {
            if (raw !== null && target.getItem(key) === raw) target.removeItem(key);
            continue;
          }
          if (!key.startsWith(prefix)) continue;
          const id = key.slice(prefix.length);
          if (uuid.test(id)) values.set(id, hash);
        }
      } catch { /* Another storage area may still be available. */ }
    }
    return values;
  };
  const remember = (id: string, hash: string) => {
    if (!uuid.test(id) || !current()) return;
    if (attachmentHash.test(hash)) {
      if (persistQueueFingerprint(sessionKey, id, hash, session)) return;
    } else {
      if (!plainHash.test(hash)) return;
      if (recover && (write(shared, id, hash) !== "unavailable" || write(session, id, hash) !== "unavailable")) return;
    }
    if (!volatile.has(id)) volatile.set(id, { hash, at: Date.now() });
  };
  const forget = (id: string) => {
    if (!uuid.test(id)) return;
    volatile.delete(id);
    if (!current()) return;
    if (recover || attachmentHash.test(unconfirmedQueueRequests(sessionKey, session).get(id) ?? ""))
      persistQueueFingerprint(sessionKey, id, undefined, session);
    if (!recover) return;
    for (const target of [session, shared]) {
      try { target?.removeItem(prefix + id); } catch { /* Expiration bounds retention. */ }
    }
  };
  const subscribe = (notify: () => void) => {
    if (!browser || !local) return () => {};
    const changed = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== local) return;
      if (event.key === null || event.key === logoutKey || (trusted && event.key?.startsWith(prefix))) notify();
    };
    browser.addEventListener("storage", changed);
    return () => browser.removeEventListener("storage", changed);
  };
  return { read, remember, forget, subscribe };
}
