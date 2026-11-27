import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { api } from "./api";

const statuses = ["pending", "native_queued", "unknown", "accepted", "rejected"] as const;
export type CodexQueueReceipt = { requestId: string; text: string; status: typeof statuses[number]; turnId?: string;
  openStatus?: "not_attempted" | "skipped" | "unknown" | "requested" };
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const unsettled = (row: CodexQueueReceipt) => row.status === "unknown" || row.status === "pending";
const terminal = (row: CodexQueueReceipt) => row.status === "accepted" || row.status === "rejected";
type Discovery = "checking" | "ready" | "unavailable" | "unsupported" | "failed";
function validReceipt(value: unknown): value is CodexQueueReceipt {
  if (!value || typeof value !== "object") return false;
  const row = value as CodexQueueReceipt;
  return typeof row.requestId === "string" && uuid.test(row.requestId) && typeof row.text === "string" &&
    statuses.includes(row.status) && (row.turnId == null || typeof row.turnId === "string") &&
    (row.status !== "accepted" || typeof row.turnId === "string" && uuid.test(row.turnId));
}

// Only unconfirmed request IDs and scoped fingerprints survive a tab reload.
// Prompt text stays with the current draft until the Mac durably receives it.
function unconfirmed(key: string): Map<string, string> {
  try {
    const values: unknown = JSON.parse(sessionStorage.getItem(key) ?? "{}");
    if (values && typeof values === "object") return new Map(Object.entries(values)
      .filter(([id, hash]) => uuid.test(id) && typeof hash === "string" && /^[a-f\d]{64}$/.test(hash)));
  } catch { /* An unavailable tab store cannot confer delivery authority. */ }
  return new Map();
}
async function fingerprint(scope: string, text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([scope, text])));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
function createQueueView(threadId: string, scope: string) {
  const path = `/api/tasks/${threadId}/codex-queue`, key = `pocket.codex-queue.pending.v1.${scope}`;
  const hashes = unconfirmed(key);
  const rows = new Map<string, CodexQueueReceipt>([...hashes.keys()].map(requestId => [requestId, { requestId, text: "", status: "unknown" }]));
  const drafts = new Map<string, () => void>();
  const busy = new Set<string>(), failedChecks = new Set<string>(), listeners = new Set<() => void>();
  const revisions = new Map<string, number>(), checks = new Map<string, number>();
  const settledAt = new Map<string, number>();
  let available = false, canSendAndOpen = false, discovery: Discovery = "checking", preparing = false;
  const snapshot = () => ({ available, canSendAndOpen, discovery, preparing, items: [...rows.values()], busy: new Set(busy), failedChecks: new Set(failedChecks), settledAt: new Map(settledAt) });
  let state = snapshot();
  const emit = () => { state = snapshot(); listeners.forEach(fn => fn()); };
  const put = (row: CodexQueueReceipt) => {
    rows.set(row.requestId, row);
    revisions.set(row.requestId, (revisions.get(row.requestId) ?? 0) + 1);
  };
  const remember = (id: string, hash?: string) => {
    if (hash) hashes.set(id, hash); else hashes.delete(id);
    try {
      const saved = unconfirmed(key);
      if (hash) saved.set(id, hash); else saved.delete(id);
      if (saved.size) sessionStorage.setItem(key, JSON.stringify(Object.fromEntries(saved))); else sessionStorage.removeItem(key);
    } catch { /* In-memory identities remain available. */ }
  };
  const matches = (row: CodexQueueReceipt, expected?: CodexQueueReceipt) => !expected ||
    (row.requestId === expected.requestId && (!expected.text || row.text === expected.text || !row.text && terminal(row)) &&
      (!expected.turnId || row.turnId === expected.turnId));
  const adopt = async (row: CodexQueueReceipt) => {
    const previous = rows.get(row.requestId), hash = hashes.get(row.requestId);
    if (!matches(row, previous) || (previous?.status === "accepted" && row.status !== "accepted")) return false;
    if (hash && !previous?.text && (row.text || !terminal(row)) && await fingerprint(scope, row.text) !== hash) return false;
    if (rows.get(row.requestId) !== previous) return false;
    if (previous && previous.status !== row.status && (row.status === "accepted" || row.status === "rejected")) settledAt.set(row.requestId, Date.now());
    put(!row.text && terminal(row) && previous?.text ? { ...row, text: previous.text } : row);
    failedChecks.delete(row.requestId);
    if (!unsettled(row)) {
      if (row.status !== "rejected") drafts.get(row.requestId)?.();
      drafts.delete(row.requestId); remember(row.requestId);
    }
    return true;
  };
  const check = async (expected: CodexQueueReceipt, signal: AbortSignal) => {
    const id = expected.requestId;
    if (busy.has(id) || signal.aborted) return;
    busy.add(id); failedChecks.delete(id); emit();
    try {
      const row = await api<CodexQueueReceipt>(`${path}/${id}`, "GET", undefined, { signal });
      if (signal.aborted) return;
      if (!validReceipt(row) || !matches(row, expected) || !await adopt(row)) throw Error();
    } catch { if (!signal.aborted) failedChecks.add(id); }
    finally { busy.delete(id); emit(); }
  };
  return {
    get: () => state, check,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async discover(eligible: boolean, signal: AbortSignal): Promise<Discovery> {
      available = false; canSendAndOpen = false; discovery = "checking"; emit();
      if (!eligible && !rows.size) { discovery = "unavailable"; emit(); return discovery; }
      const seen = new Map(revisions);
      try {
        const result = await api<{ available: boolean; canSendAndOpen?: boolean; items: CodexQueueReceipt[] }>(path, "GET", undefined, { signal });
        if (signal.aborted) return discovery;
        if (typeof result?.available !== "boolean" || !Array.isArray(result.items) || !result.items.every(validReceipt)) throw Error();
        available = eligible && result.available && !!globalThis.crypto?.subtle;
        canSendAndOpen = available && result.canSendAndOpen === true;
        discovery = available ? "ready" : "unavailable";
        for (const row of result.items) {
          if (!signal.aborted && !busy.has(row.requestId) && revisions.get(row.requestId) === seen.get(row.requestId)) await adopt(row);
        }
      } catch (error) {
        if (signal.aborted) return discovery;
        available = false; canSendAndOpen = false;
        discovery = (error as { status?: number })?.status === 404 ? "unsupported" : "failed";
      }
      emit(); return discovery;
    },
    async recheckRecent(signal: AbortSignal) {
      if (document.visibilityState !== "visible" || signal.aborted) return;
      const candidates = [...rows.values()].filter(row => (unsettled(row) || row.status === "native_queued") && !busy.has(row.requestId));
      candidates.sort((a, b) => Number(drafts.has(b.requestId)) - Number(drafts.has(a.requestId)));
      // Two rounds for up to three visible-view receipts. No background queue writes or continuous polling.
      for (const row of candidates.filter(row => (checks.get(row.requestId) ?? 0) < 2).slice(0, 3)) {
        if (signal.aborted || document.visibilityState !== "visible") return;
        checks.set(row.requestId, (checks.get(row.requestId) ?? 0) + 1);
        await check(row, signal);
      }
    },
    async matchUnknown(text: string) {
      const known = [...rows.values()].find(row => unsettled(row) && row.text && row.text === text);
      if (known || !hashes.size) return known;
      const digest = await fingerprint(scope, text);
      return [...rows.values()].find(row => unsettled(row) && hashes.get(row.requestId) === digest);
    },
    async add(raw: string, ownsDraft: () => boolean, consumeDraft: () => void, signal: AbortSignal) {
      const text = raw.trim();
      if (!available || preparing || !text || raw.length > 16000 || signal.aborted) return;
      preparing = true; emit();
      let requestId = "";
      try {
        const hash = await fingerprint(scope, text);
        if (signal.aborted || !available || !ownsDraft()) return;
        const prior = [...rows.values()].find(row => unsettled(row) && (row.text === text || hashes.get(row.requestId) === hash));
        if (prior) { await check(prior, signal); return; }
        requestId = crypto.randomUUID();
        const pending: CodexQueueReceipt = { requestId, text, status: "pending" };
        remember(requestId, hash); drafts.set(requestId, consumeDraft); busy.add(requestId); put(pending); emit();
        const result = canSendAndOpen
          ? await api<CodexQueueReceipt>(`/api/tasks/${threadId}/send`, "POST", { intent: "queue-and-open", requestId, text })
          : await api<CodexQueueReceipt>(path, "POST", { requestId, text });
        if (!validReceipt(result) || !matches(result, pending) || !await adopt(result)) throw Error();
      } catch (error) {
        if (requestId) {
          // The admission endpoint reserves before touching Codex. HTTP 400/403/404/409 reports an unadmitted request.
          const rejected = [400, 403, 404, 409].includes((error as { status?: number })?.status ?? 0);
          put({ requestId, text, status: rejected ? "rejected" : "unknown" });
          if (rejected) { settledAt.set(requestId, Date.now()); remember(requestId); drafts.delete(requestId); }
        }
      } finally { preparing = false; busy.delete(requestId); emit(); }
    },
  };
}

export function useCodexQueue(threadId: string, scope: string, eligible: boolean, online: boolean) {
  const view = useMemo(() => createQueueView(threadId, scope), [threadId, scope]);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController(); lifetime.current = controller;
    return () => controller.abort();
  }, [view]);
  const state = useSyncExternalStore(view.subscribe, view.get, view.get);
  const retryProbe = useRef<() => void>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    let pending = false, retries = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const probe = async () => {
      if (pending || !online || controller.signal.aborted) return;
      pending = true; clearTimeout(timer);
      const result = await view.discover(eligible, controller.signal);
      pending = false;
      if (controller.signal.aborted || !eligible || retries >= 2 || !["failed", "unavailable"].includes(result)) return;
      const delay = result === "failed" && retries === 0 ? 1800 : 32000;
      retries++;
      timer = setTimeout(() => { if (document.visibilityState === "visible") void probe(); }, delay);
    };
    retryProbe.current = () => { if (!pending) { retries = 0; void probe(); } };
    void probe();
    return () => { controller.abort(); clearTimeout(timer); retryProbe.current = () => {}; };
  }, [view, online, eligible]);
  const waiting = state.items.filter(row => unsettled(row) || row.status === "native_queued").map(row => row.requestId).join(",");
  useEffect(() => {
    if (!online || !waiting) return;
    const controller = new AbortController();
    const run = () => { void view.recheckRecent(controller.signal); };
    const early = setTimeout(run, 4000), late = setTimeout(run, 20000);
    return () => { clearTimeout(early); clearTimeout(late); controller.abort(); };
  }, [view, online, waiting]);
  return { ...state, available: eligible && online && state.available, refresh: () => retryProbe.current(), matchUnknown: view.matchUnknown,
    add: async (text: string, owns: () => boolean, consume: () => void) => { if (lifetime.current) await view.add(text, owns, consume, lifetime.current.signal); },
    check: async (row: CodexQueueReceipt) => { if (lifetime.current) await view.check(row, lifetime.current.signal); } };
}
