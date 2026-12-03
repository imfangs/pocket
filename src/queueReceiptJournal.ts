import { persistQueueFingerprint, queueFingerprint, sha256Text, unconfirmedQueueRequests } from "./queueRequestIdentity.ts";

const sharedPrefix = "pocket.codex-queue.receipt.v1:";
const pinnedPrefix = "pocket.messages.pinned.v1:";
const logoutPrefix = "pocket.codex-queue.logout.v1:";
const sessionPrefix = "pocket.codex-queue.pending.v1.";
const localLogouts = new Map<string, string>();
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const plainHash = /^[a-f\d]{64}$/;
const attachmentHash = /^[a-f\d]{64}\.[a-f\d]{64}$/;
export const queueReceiptTtlMs = 24 * 60 * 60 * 1000;

type Browser = Pick<Window, "localStorage" | "sessionStorage" | "addEventListener" | "removeEventListener"> &
  { navigator?: Pick<Navigator, "locks"> };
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
    for (const family of [sharedPrefix, pinnedPrefix]) {
      const prefix = family + machine + ":";
      for (const id of keys(shared, prefix)) {
        // A new login can already use the new generation in another tab.
        if (!marked || !id.startsWith(prefix + generation(shared, machine) + ":")) shared?.removeItem(id);
      }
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

function receiptScope(runScope: string, trustedReadingScope: string | undefined, browser: Browser | undefined) {
  const first = runScope.indexOf(":"), last = runScope.lastIndexOf(":");
  const machine = runScope.slice(0, first), threadId = runScope.slice(last + 1);
  const source = runScope.slice(first + 1, last);
  const validScope = first > 0 && last > first && /^[a-z][a-z0-9-]{0,31}$/.test(machine) && uuid.test(threadId);
  const trusted = validScope && !!trustedReadingScope && trustedReadingScope === source && source.length <= 512 &&
    !["unscoped", "unknown", "pending"].includes(source);
  const tabOnly = validScope && source === "unscoped" && !trustedReadingScope;
  const local = storage(browser, "localStorage"), session = storage(browser, "sessionStorage");
  const epoch = () => generation(local, machine) || generation(session, machine);
  const initialGeneration = epoch(), initialLocalLogout = localLogouts.get(machine);
  const current = () => epoch() === initialGeneration && localLogouts.get(machine) === initialLocalLogout;
  return { machine, threadId, source, trusted, tabOnly, local, session, initialGeneration, current };
}

/** The authenticated catalog supplies trustedReadingScope. Draft contents stay in their tab. */
export function createQueueReceiptJournal(runScope: string, trustedReadingScope?: string, browser: Browser | undefined = currentBrowser()) {
  const { machine, threadId, source, trusted, tabOnly, local, session, initialGeneration, current } =
    receiptScope(runScope, trustedReadingScope, browser);
  const shared = trusted ? local : null, recover = trusted || tabOnly;
  const sessionKey = sessionPrefix + runScope, logoutKey = logoutPrefix + machine;
  const machinePrefix = sharedPrefix + machine + ":";
  const prefix = machinePrefix + initialGeneration + ":" + JSON.stringify([source, threadId]) + ":";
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

export interface PinnedReceiptRecord {
  route: "messages";
  requestId: string;
  expectedTurnId: string;
  fingerprint: string;
  submittedTextSha256: string;
}
type PinnedReservation = { kind: "reserved" | "existing"; record: PinnedReceiptRecord } | { kind: "unavailable" };
type PinnedIdentity = Pick<PinnedReceiptRecord, "requestId" | "expectedTurnId">;
export const maxPinnedReceiptsPerThread = 50;

function pinnedIdentity(raw: string | null) {
  if (!raw) return null;
  const fields = raw.split(":");
  if (fields.length !== 3) return null;
  const [at, requestId, expectedTurnId] = fields;
  const createdAt = Number(at);
  return Number.isSafeInteger(createdAt) && createdAt > 0 &&
    uuid.test(requestId) && uuid.test(expectedTurnId) ? { createdAt, requestId, expectedTurnId } : null;
}

/** A pinned write can outlive both its tab and the writer connection. Only a verified original receipt settles it. */
export function createPinnedReceiptJournal(runScope: string, trustedReadingScope?: string, browser: Browser | undefined = currentBrowser()) {
  const { machine, threadId, source, trusted, local, initialGeneration, current } = receiptScope(runScope, trustedReadingScope, browser);
  const threadPrefix = pinnedPrefix + machine + ":" + initialGeneration + ":" + threadId + ":";
  const prefix = threadPrefix + JSON.stringify(source) + ":";
  const locks = browser?.navigator?.locks;
  const captured = new Map<string, PinnedIdentity>();
  const unavailable = () => new Error("暂时无法读取，请重试。");
  // Display a read-only hint from the same identities that match() will check.
  // Storage changes refresh this snapshot independently of composer keystrokes.
  const readFingerprints = () => {
    if (!trusted || !current()) return [];
    try {
      return [...new Set([...captured.keys(), ...keys(local, prefix).map(key => key.slice(prefix.length))])].filter(key => plainHash.test(key)).sort();
    } catch { return [...captured.keys()].sort(); }
  };
  let fingerprints = readFingerprints();
  const listeners = new Set<() => void>();
  const refreshFingerprints = () => {
    const next = readFingerprints();
    if (next.length === fingerprints.length && next.every((key, index) => key === fingerprints[index])) return;
    fingerprints = next;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    const changed = (event: StorageEvent) => {
      if ((!event.storageArea || event.storageArea === local) &&
          (event.key === null || event.key === logoutPrefix + machine || event.key.startsWith(prefix))) refreshFingerprints();
    };
    listeners.add(listener);
    browser?.addEventListener("storage", changed);
    refreshFingerprints();
    return () => { listeners.delete(listener); browser?.removeEventListener("storage", changed); };
  };

  // Retire the disk metadata after 24h. A view that saw the original can still check that ID;
  // passing the disk deadline during a click or receipt read never changes its destination.
  // Mutations to these keys share the same short Web Lock across browser processes.
  const prune = (matching?: string) => {
    if (!local || !current()) throw unavailable();
    const now = Date.now();
    for (const key of keys(local, prefix)) {
      const identity = pinnedIdentity(local.getItem(key)), fingerprint = key.slice(prefix.length);
      if (!identity || !plainHash.test(fingerprint)) continue;
      const age = now - identity.createdAt;
      if (age >= 0 && age < queueReceiptTtlMs) continue;
      if ((!matching || fingerprint === matching) && !captured.has(fingerprint)) captured.set(fingerprint, identity);
      local.removeItem(key);
    }
    refreshFingerprints();
  };
  const pruneExpired = async () => {
    if (!trusted || !local || !locks || !current()) return;
    try {
      if (keys(local, prefix).length) await locks.request(prefix, async () => prune());
    } catch { /* The next read or admission will check storage again. */ }
  };
  const original = (fingerprint: string) => {
    if (!current()) throw unavailable();
    const observed = captured.get(fingerprint);
    if (observed) return observed;
    const raw = local?.getItem(prefix + fingerprint) ?? null;
    if (raw === null) return null;
    const identity = pinnedIdentity(raw);
    if (!identity) throw unavailable();
    captured.set(fingerprint, identity);
    return identity;
  };
  const recordFor = (identity: PinnedIdentity, fingerprint: string, submittedTextSha256: string): PinnedReceiptRecord =>
    ({ route: "messages", requestId: identity.requestId, expectedTurnId: identity.expectedTurnId, fingerprint, submittedTextSha256 });
  const hashes = (text: string) => Promise.all([queueFingerprint(runScope, text.trim(), []), sha256Text(text.trim())]);
  const match = async (text: string): Promise<PinnedReceiptRecord | null> => {
    if (!current()) throw unavailable();
    if (!trusted) {
      // A legacy Mac without a reading scope has never issued a shared pinned submission.
      // A cached or missing scope must wait if this Mac/chat already has an unresolved pin.
      if (keys(local, threadPrefix).length) throw unavailable();
      return null;
    }
    if (!captured.size && !keys(local, prefix).length) return null;
    const [fingerprint, submittedTextSha256] = await hashes(text);
    // A read-only recovery remains possible on a browser that lost Web Locks support.
    const find = async () => {
      const prior = original(fingerprint);
      if (locks && local) prune(fingerprint);
      return prior ? recordFor(prior, fingerprint, submittedTextSha256) : null;
    };
    return locks ? locks.request(prefix, find) : find();
  };
  const reserve = async (text: string, requestId: string, expectedTurnId: string): Promise<PinnedReservation> => {
    if (!text.trim() || !trusted || !local || !locks || !uuid.test(requestId) || !uuid.test(expectedTurnId)) return { kind: "unavailable" };
    try {
      const [fingerprint, submittedTextSha256] = await hashes(text);
      return await locks.request(prefix, async (): Promise<PinnedReservation> => {
        prune(fingerprint);
        const prior = original(fingerprint);
        if (prior) return { kind: "existing", record: recordFor(prior, fingerprint, submittedTextSha256) };
        const rows = keys(local, prefix);
        if (rows.length >= maxPinnedReceiptsPerThread || rows.some(key => pinnedIdentity(local.getItem(key))?.requestId === requestId))
          return { kind: "unavailable" };
        const key = prefix + fingerprint, raw = [Date.now(), requestId, expectedTurnId].join(":");
        local.setItem(key, raw);
        if (!current()) { local.removeItem(key); return { kind: "unavailable" }; }
        if (local.getItem(key) !== raw) return { kind: "unavailable" };
        const record = recordFor({ requestId, expectedTurnId }, fingerprint, submittedTextSha256);
        captured.set(fingerprint, { requestId, expectedTurnId });
        refreshFingerprints();
        return { kind: "reserved", record };
      });
    } catch { return { kind: "unavailable" }; }
  };
  const settle = async (record: PinnedReceiptRecord) => {
    if (!trusted || !current() || record.route !== "messages" || !plainHash.test(record.fingerprint)) return;
    const matches = (identity?: PinnedIdentity | null) =>
      identity?.requestId === record.requestId && identity.expectedTurnId === record.expectedTurnId;
    if (matches(captured.get(record.fingerprint))) captured.delete(record.fingerprint);
    if (!locks || !local) { refreshFingerprints(); return; }
    try {
      await locks.request(prefix, async () => {
        const key = prefix + record.fingerprint;
        if (current() && matches(pinnedIdentity(local.getItem(key)))) local.removeItem(key);
      });
    } catch { /* A later verified check may release an inaccessible record. */ }
    refreshFingerprints();
  };
  const withSendLock = async (text: string, attempt: () => Promise<void>): Promise<boolean> => {
    if (!locks) { await attempt(); return true; }
    // All plaintext routes for this chat share this short-lived per-draft admission fence,
    // including tabs whose authenticated reading scope is still loading. Sibling clicks
    // never queue up to become fresh POSTs after the first writer releases its lock.
    const fingerprint = await queueFingerprint(machine + ":" + threadId, text.trim(), []);
    return locks.request("pocket.send:" + fingerprint, { ifAvailable: true }, async lock => {
      if (!lock) return false;
      await attempt();
      return true;
    });
  };
  return { match, reserve, settle, withSendLock, pruneExpired, subscribe, getFingerprints: () => fingerprints as readonly string[] };
}
