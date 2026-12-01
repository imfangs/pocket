import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { api } from "./api";
import { hashParts, persistQueueFingerprint, queueFingerprint as fingerprint, sameQueueDraft, unconfirmedQueueRequests } from "./queueRequestIdentity.ts";
import { MAX_ATTACHMENTS } from "../shared/attachment-limits.mjs";
import type { PublicAttachment } from "./attachmentTypes";

const statuses = ["pending", "native_queued", "unknown", "accepted", "rejected"] as const;
export type CodexQueueReceipt = { requestId: string; text: string; status: typeof statuses[number]; turnId?: string; attachmentIds?: readonly string[];
  openStatus?: "not_attempted" | "skipped" | "unknown" | "requested" };
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const unsettled = (row: CodexQueueReceipt) => row.status === "unknown" || row.status === "pending";
const terminal = (row: CodexQueueReceipt) => row.status === "accepted" || row.status === "rejected";
type Discovery = "checking" | "ready" | "unavailable" | "unsupported" | "failed";
export const sameQueueFiles = (left: readonly string[] = [], right: readonly string[] = []) =>
  left.length === right.length && left.every((id, index) => id === right[index]);
function validReceipt(value: unknown): value is CodexQueueReceipt {
  if (!value || typeof value !== "object") return false;
  const row = value as CodexQueueReceipt;
  return typeof row.requestId === "string" && uuid.test(row.requestId) && typeof row.text === "string" &&
    (row.attachmentIds === undefined || Array.isArray(row.attachmentIds) && row.attachmentIds.length <= MAX_ATTACHMENTS &&
      row.attachmentIds.every(id => typeof id === "string" && uuid.test(id)) && new Set(row.attachmentIds).size === row.attachmentIds.length) &&
    statuses.includes(row.status) && (row.turnId == null || typeof row.turnId === "string") &&
    (row.status !== "accepted" || typeof row.turnId === "string" && uuid.test(row.turnId));
}

function createQueueView(threadId: string, scope: string) {
  const path = `/api/tasks/${threadId}/codex-queue`, key = `pocket.codex-queue.pending.v1.${scope}`;
  const hashes = unconfirmedQueueRequests(key);
  const rows = new Map<string, CodexQueueReceipt>([...hashes.keys()].map(requestId => [requestId, { requestId, text: "", status: "unknown" }]));
  const drafts = new Map<string, () => void>();
  const knownContent = new Set<string>(), names = new Map<string, readonly string[]>();
  const busy = new Set<string>(), failedChecks = new Set<string>(), listeners = new Set<() => void>();
  const revisions = new Map<string, number>(), checks = new Map<string, number>();
  const settledAt = new Map<string, number>();
  let available = false, canSendAndOpen = false, discovery: Discovery = "checking", preparing = false;
  let canSendAttachments = false, canReserveNativeAttachments = false, maxNativeImageBytes = 0;
  const snapshot = () => ({ available, canSendAndOpen, canSendAttachments, canReserveNativeAttachments, maxNativeImageBytes,
    attachmentNames: new Map(names), discovery, preparing, items: [...rows.values()], busy: new Set(busy), failedChecks: new Set(failedChecks), settledAt: new Map(settledAt) });
  let state = snapshot();
  const emit = () => { state = snapshot(); listeners.forEach(fn => fn()); };
  const put = (row: CodexQueueReceipt) => {
    knownContent.add(row.requestId);
    rows.set(row.requestId, row);
    revisions.set(row.requestId, (revisions.get(row.requestId) ?? 0) + 1);
  };
  const remember = (id: string, hash?: string) => {
    if (hash) hashes.set(id, hash); else hashes.delete(id);
    persistQueueFingerprint(key, id, hash);
  };
  const matches = (row: CodexQueueReceipt, expected?: CodexQueueReceipt) => !expected ||
    (row.requestId === expected.requestId && (!knownContent.has(expected.requestId) ||
      sameQueueFiles(row.attachmentIds, expected.attachmentIds) && (row.text === expected.text || !row.text && terminal(row))) &&
      (!expected.turnId || row.turnId === expected.turnId));
  const adopt = async (row: CodexQueueReceipt) => {
    const previous = rows.get(row.requestId), hash = hashes.get(row.requestId);
    if (!matches(row, previous) || (previous?.status === "accepted" && row.status !== "accepted")) return false;
    if (hash && !knownContent.has(row.requestId)) {
      const ids = row.attachmentIds ?? [];
      if (row.text || !terminal(row)) {
        if (await fingerprint(scope, row.text, ids) !== hash) return false;
      } else {
        const storedManifest = hash.includes(".") ? hash.split(".")[0] : undefined;
        const receivedManifest = ids.length ? await hashParts([scope, ids]) : undefined;
        if (storedManifest !== receivedManifest) return false;
      }
    }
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
    claimVerifiedDraft(requestId: string, consume: () => void) { drafts.set(requestId, consume); },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async discover(eligible: boolean, signal: AbortSignal): Promise<Discovery> {
      available = false; canSendAndOpen = canSendAttachments = canReserveNativeAttachments = false; maxNativeImageBytes = 0; discovery = "checking"; emit();
      if (!eligible && !rows.size) { discovery = "unavailable"; emit(); return discovery; }
      const seen = new Map(revisions);
      try {
        const result = await api<{ available: boolean; canSendAndOpen?: boolean; canSendAttachments?: boolean;
          canReserveNativeAttachments?: boolean; maxNativeImageBytes?: number; items: CodexQueueReceipt[] }>(path, "GET", undefined, { signal });
        if (signal.aborted) return discovery;
        if (typeof result?.available !== "boolean" || !Array.isArray(result.items) || !result.items.every(validReceipt)) throw Error();
        available = eligible && result.available && !!globalThis.crypto?.subtle;
        canSendAndOpen = available && result.canSendAndOpen === true;
        maxNativeImageBytes = Number.isSafeInteger(result.maxNativeImageBytes) && result.maxNativeImageBytes! > 0 ? result.maxNativeImageBytes! : 0;
        canSendAttachments = canSendAndOpen && result.canSendAttachments === true && maxNativeImageBytes > 0;
        canReserveNativeAttachments = canSendAttachments && result.canReserveNativeAttachments === true;
        discovery = available ? "ready" : "unavailable";
        for (const row of result.items) {
          if (!signal.aborted && !busy.has(row.requestId) && revisions.get(row.requestId) === seen.get(row.requestId)) await adopt(row);
        }
      } catch (error) {
        if (signal.aborted) return discovery;
        available = false; canSendAndOpen = canSendAttachments = canReserveNativeAttachments = false;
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
    async matchUnknown(text: string, ids: readonly string[]) {
      const known = [...rows.values()].find(row => unsettled(row) && knownContent.has(row.requestId) && row.text === text && sameQueueFiles(row.attachmentIds, ids));
      if (known || !hashes.size) return known;
      const digest = await fingerprint(scope, text, ids);
      return [...rows.values()].find(row => unsettled(row) && sameQueueDraft(hashes.get(row.requestId), digest));
    },
    async add(raw: string, files: readonly PublicAttachment[], ownsDraft: () => boolean, consumeDraft: () => void, signal: AbortSignal) {
      const text = raw.trim();
      const ids = files.map(file => file.id);
      if (!available || preparing || (!text && !ids.length) || raw.length > 16000 || signal.aborted || ids.length && !canSendAttachments) return;
      preparing = true; emit();
      let requestId = "";
      try {
        const hash = await fingerprint(scope, text, ids);
        if (signal.aborted || !available || !ownsDraft() || ids.length && !canSendAttachments) return;
        const prior = [...rows.values()].find(row => unsettled(row) && (sameQueueDraft(hashes.get(row.requestId), hash) ||
          knownContent.has(row.requestId) && row.text === text && sameQueueFiles(row.attachmentIds, ids)));
        if (prior) { await check(prior, signal); return; }
        requestId = crypto.randomUUID();
        const pending: CodexQueueReceipt = { requestId, text, status: "pending", ...(ids.length ? {attachmentIds:ids} : {}) };
        if (ids.length) names.set(requestId, files.map(file => file.name));
        remember(requestId, hash); drafts.set(requestId, consumeDraft); busy.add(requestId); put(pending); emit();
        const result = canSendAndOpen
          ? await api<CodexQueueReceipt>(`/api/tasks/${threadId}/send`, "POST", { intent: "queue-and-open", requestId, text, ...(ids.length ? {attachments:ids} : {}) })
          : await api<CodexQueueReceipt>(path, "POST", { requestId, text });
        if (!validReceipt(result) || !matches(result, pending) || !await adopt(result)) throw Error();
      } catch (error) {
        if (requestId) {
          // The admission endpoint reserves before touching Codex. HTTP 400/403/404/409 reports an unadmitted request.
          const rejected = [400, 403, 404, 409, 413].includes((error as { status?: number })?.status ?? 0);
          put({ requestId, text, status: rejected ? "rejected" : "unknown", ...(ids.length ? {attachmentIds:ids} : {}) });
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
    claimVerifiedDraft:view.claimVerifiedDraft,
    add: async (text: string, files: readonly PublicAttachment[], owns: () => boolean, consume: () => void) => {
      if (lifetime.current) await view.add(text, files, owns, consume, lifetime.current.signal);
    },
    check: async (row: CodexQueueReceipt) => { if (lifetime.current) await view.check(row, lifetime.current.signal); } };
}
