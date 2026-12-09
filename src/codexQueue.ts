import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { api } from "./api";
import { createWithdrawals, unresolvedWithdrawal, validWithdrawal, type Withdrawal } from "./nativeQueueWithdrawal";
import { hashParts, queueFingerprint as fingerprint, sameQueueDraft } from "./queueRequestIdentity.ts";
import { createQueueReceiptJournal } from "./queueReceiptJournal.ts";
import { recoveredQueueEcho, visibleQueueEcho } from "./queueReceiptEcho.ts";
import type { History, SavedTranscript } from "./conversationFeed";
import { MAX_ATTACHMENTS } from "../shared/attachment-limits.mjs";
import type { PublicAttachment } from "./attachmentTypes";
import { manualReceiptFailure, ReceiptMismatchError, type ManualReceiptCheck, type ReceiptCheckReporter } from "./receiptCheck.ts";

const statuses = ["pending", "native_queued", "unknown", "accepted", "rejected"] as const;
export type CodexQueueReceipt = { requestId: string; text: string; status: typeof statuses[number]; turnId?: string; attachmentIds?: readonly string[];
  queueObservation?: { state: "absent_without_echo"; threadId: string; requestId: string };
  withdrawRevision?: number; withdrawal?: Withdrawal;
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
    (row.withdrawal === undefined || validWithdrawal(row.withdrawal, row.requestId)) &&
    statuses.includes(row.status) && (row.turnId == null || typeof row.turnId === "string") &&
    (row.status !== "accepted" || typeof row.turnId === "string" && uuid.test(row.turnId));
}

function createQueueView(threadId: string, scope: string, trustedReadingScope?: string) {
  const path = `/api/tasks/${threadId}/codex-queue`;
  const journal = createQueueReceiptJournal(scope, trustedReadingScope);
  const hashes = journal.read();
  const needsReview = new Set([...hashes].filter(([, hash]) => !hash.includes(".")).map(([id]) => id));
  const rows = new Map<string, CodexQueueReceipt>([...hashes.keys()].map(requestId => [requestId, { requestId, text: "", status: "unknown" }]));
  const drafts = new Map<string, () => void>();
  const knownContent = new Set<string>(), names = new Map<string, readonly string[]>();
  const busy = new Set<string>(), manualChecks = new Map<string, ManualReceiptCheck>(), listeners = new Set<() => void>();
  const revisions = new Map<string, number>(), checks = new Map<string, number>();
  const settledAt = new Map<string, number>();
  const echoChecks = new Set<string>();
  let preparation: { requestId?: string } | null = null;
  let available = false, canSendAndOpen = false, discovery: Discovery = "checking";
  let canSendAttachments = false, canReserveNativeAttachments = false, maxNativeImageBytes = 0;
  const withdrawals = createWithdrawals(threadId,scope,() => emit());
  let canWithdrawOwnQueued = false;
  const withdrawable = new Map<string, number>();
  const hasOutstanding = () => hashes.size > 0 || [...rows.values()].some(unsettled);
  const snapshot = () => ({ needsReview: new Set(needsReview), outstanding: hasOutstanding(),
    unresolvedFingerprints: [...rows.values()].filter(row => unsettled(row) || needsReview.has(row.requestId)).flatMap(row => hashes.get(row.requestId) ?? []),
    available, canWithdrawOwnQueued, withdrawable:new Map(withdrawable), withdrawals:new Map(withdrawals.records), withdrawing:new Set(withdrawals.busy), canSendAndOpen, canSendAttachments, canReserveNativeAttachments, maxNativeImageBytes,
    attachmentNames: new Map(names), discovery, preparing: !!preparation, items: [...rows.values()], busy: new Set(busy), manualChecks: new Map(manualChecks), settledAt: new Map(settledAt) });
  let state = snapshot();
  const emit = () => { state = snapshot(); listeners.forEach(fn => fn()); };
  const reportManualCheck: ReceiptCheckReporter = (id, result) => {
    if (manualChecks.get(id) === result) return;
    if (result) manualChecks.set(id, result);
    else manualChecks.delete(id);
    emit();
  };
  const put = (row: CodexQueueReceipt) => {
    if (rows.get(row.requestId)?.status !== row.status || row.withdrawal?.status === "withdrawn") manualChecks.delete(row.requestId);
    if (row.withdrawal) withdrawals.adopt(row.withdrawal,"original");
    knownContent.add(row.requestId);
    rows.set(row.requestId, row);
    revisions.set(row.requestId, (revisions.get(row.requestId) ?? 0) + 1);
  };
  const setWithdrawalRevision = (row: CodexQueueReceipt) => {
    if (canWithdrawOwnQueued && row.status === "native_queued" && (!row.withdrawal ||
        !unresolvedWithdrawal(row.withdrawal) && row.withdrawal.status !== "withdrawn") &&
        Number.isSafeInteger(row.withdrawRevision) && row.withdrawRevision! >= 0) {
      withdrawable.set(row.requestId, row.withdrawRevision!);
    } else withdrawable.delete(row.requestId);
  };
  const remember = (id: string, hash?: string) => {
    if (hash) { hashes.set(id, hash); journal.remember(id, hash); }
    else { hashes.delete(id); needsReview.delete(id); journal.forget(id); }
  };
  const syncJournal = () => {
    const current = journal.read();
    let changed = false;
    for (const [id, hash] of current) {
      if (hashes.has(id) || hash.includes(".")) continue;
      hashes.set(id, hash); needsReview.add(id);
      if (!rows.has(id)) rows.set(id, { requestId: id, text: "", status: "unknown" });
      changed = true;
    }
    for (const id of needsReview) {
      if (current.has(id)) continue;
      hashes.delete(id); needsReview.delete(id); changed = true;
      if (rows.get(id)?.status === "unknown" && !knownContent.has(id)) rows.delete(id);
      settledAt.delete(id);
    }
    if (changed) emit();
  };
  const finishReview = (id: string) => {
    const row = rows.get(id);
    if (!needsReview.has(id) || !row || !["accepted", "native_queued"].includes(row.status)) return;
    remember(id); settledAt.delete(id); manualChecks.delete(id); emit();
  };
  const matches = (row: CodexQueueReceipt, expected?: CodexQueueReceipt) => !expected ||
    (row.requestId === expected.requestId && (!knownContent.has(expected.requestId) ||
      sameQueueFiles(row.attachmentIds, expected.attachmentIds) && (row.text === expected.text || !row.text && (terminal(row) || row.withdrawal?.status === "withdrawn"))) &&
      (!expected.turnId || row.turnId === expected.turnId));
  const adopt = async (row: CodexQueueReceipt, signal?: AbortSignal) => {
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
    if (signal?.aborted || rows.get(row.requestId) !== previous) return false;
    if (previous && previous.status !== row.status && (row.status === "accepted" || row.status === "rejected")) settledAt.set(row.requestId, Date.now());
    put(!row.text && (terminal(row) || row.withdrawal?.status === "withdrawn") && previous?.text ? { ...row, text: previous.text } : row);
    if (!unsettled(row)) {
      if (row.status !== "rejected") drafts.get(row.requestId)?.();
      drafts.delete(row.requestId);
      // A receipt list can reach another tab before its storage event. Only
      // a view that owns this fingerprint may release the shared identity.
      if (hash && (!needsReview.has(row.requestId) || row.status === "rejected" || row.withdrawal?.status === "withdrawn"))
        remember(row.requestId);
    }
    return true;
  };
  const receiptReads = new Map<string, { deep: boolean; done: Promise<void> }>();
  const readReceipt = async (expected: CodexQueueReceipt, signal: AbortSignal, deep: boolean, echoTurn?: string) => {
    const id = expected.requestId;
    // Only explicit original-message checks announce progress on this receipt.
    if (deep) manualChecks.set(id, "checking");
    busy.add(id); emit();
    try {
      const row = await api<CodexQueueReceipt>(`${path}/${id}${deep ? "?depth=deep" : ""}`, "GET", undefined, { signal });
      if (signal.aborted) return;
      if (!validReceipt(row) || !matches(row, expected) || echoTurn && row.status === "accepted" && row.turnId !== echoTurn)
        throw new ReceiptMismatchError("回执与原消息不匹配，请稍后再核对。");
      if (echoTurn && row.status !== "accepted") return;
      const prior = rows.get(id);
      if (!await adopt(row,signal)) {
        if (signal.aborted || rows.get(id) !== prior) return;
        throw new ReceiptMismatchError("回执与原消息不匹配，请稍后再核对。");
      }
      if (echoTurn && preparation?.requestId === id) preparation = null;
      setWithdrawalRevision(row);
      if (deep && row.withdrawal?.status !== "withdrawn" &&
          (row.status === "unknown" || row.status === "pending" || row.status === "native_queued"))
        manualChecks.set(id, row.status === "unknown" && !row.withdrawal && !row.attachmentIds?.length &&
          row.queueObservation?.state === "absent_without_echo" && row.queueObservation.threadId === threadId &&
          row.queueObservation.requestId === id ? "absent_without_echo" : row.status);
    } catch (error) {
      if (deep && !signal.aborted) manualChecks.set(id, manualReceiptFailure(error));
    } finally {
      if (deep && manualChecks.get(id) === "checking") manualChecks.delete(id);
      receiptReads.delete(id);
      if (preparation?.requestId !== id) busy.delete(id);
      emit();
    }
  };
  const check = async (expected: CodexQueueReceipt, signal: AbortSignal, deep = false, echoTurn?: string): Promise<void> => {
    const id = expected.requestId;
    if (signal.aborted) return;
    const reading = receiptReads.get(id);
    if (reading) {
      await reading.done;
      const current = rows.get(id) ?? expected;
      if (deep && !reading.deep && !signal.aborted && !terminal(current))
        await check(current, signal, true);
      return;
    }
    if (busy.has(id) && !echoTurn) return;
    const done = readReceipt(expected, signal, deep, echoTurn);
    receiptReads.set(id, { deep, done });
    await done;
  };
  const requestWithdrawal = async (id: string, revision: number | null, signal: AbortSignal, priorId?: string) => {
    const result = await withdrawals.request(id,revision,signal,priorId);
    if (result === "check-original" && !signal.aborted) {
      // A losing click can have no receipt of its own. Read the original
      // submission; a 404/409 alone says nothing about its disposition.
      await check(rows.get(id) ?? {requestId:id,text:"",status:"unknown"}, signal);
    }
    return !!result;
  };
  return {
    get: () => state, check, finishReview, reportManualCheck,
    hasOutstanding() { syncJournal(); return hasOutstanding(); },
    watchJournal: () => { const unsubscribe = journal.subscribe(syncJournal); syncJournal(); return unsubscribe; },
    checkEcho(source: History | SavedTranscript, signal: AbortSignal) {
      if (signal.aborted || document.visibilityState !== "visible" || receiptReads.size ||
          (source.source !== "desktop" && source.source !== "rollout")) return;
      for (const row of rows.values()) {
        if (terminal(row) || !knownContent.has(row.requestId) || echoChecks.has(row.requestId)) continue;
        const message = visibleQueueEcho(row, source.messages);
        if (!message?.turnId || !uuid.test(message.turnId)) continue;
        // The bubble can arrive before the POST response. Wake one read of its
        // original receipt; only the Mac's reply can confirm the submission.
        echoChecks.add(row.requestId);
        void check(row, signal, false, message.turnId);
        return;
      }
    },
    async observeEcho(source: History | SavedTranscript, signal: AbortSignal) {
      for (const id of needsReview) {
        const row = rows.get(id), hash = hashes.get(id);
        if (row?.status !== "accepted" || !row.turnId || !hash) continue;
        if (await recoveredQueueEcho(scope, id, row.turnId, hash, source) && !signal.aborted &&
            document.visibilityState === "visible" && rows.get(id) === row) finishReview(id);
      }
    },
    async withdraw(id: string, expectedRevision: number, signal: AbortSignal) {
      const item = rows.get(id), revision = withdrawable.get(id);
      if (!canWithdrawOwnQueued || item?.status !== "native_queued" || item.withdrawRevision !== expectedRevision || !Number.isSafeInteger(revision) || revision! < 0 || revision !== expectedRevision) return;
      await requestWithdrawal(id,revision!,signal,item.withdrawal?.operationId);
    },
    observeWithdrawal(row: Withdrawal) {
      if (!validWithdrawal(row,row.originalRequestId) || withdrawals.records.get(row.originalRequestId) === row) return;
      if (withdrawals.adopt(row,"original")) emit();
    },
    checkWithdrawal: (id: string, signal: AbortSignal, operationId?: string) => requestWithdrawal(id,null,signal,operationId),
    claimVerifiedDraft(requestId: string, consume: () => void) { drafts.set(requestId, consume); },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async discover(eligible: boolean, signal: AbortSignal): Promise<Discovery> {
      available = false; canSendAndOpen = canSendAttachments = canReserveNativeAttachments = false; maxNativeImageBytes = 0; discovery = "checking"; emit();
      if (!eligible && !rows.size) { canWithdrawOwnQueued = false; withdrawable.clear(); discovery = "unavailable"; emit(); return discovery; }
      const seen = new Map(revisions);
      try {
        const result = await api<{ available: boolean; canWithdrawOwnQueued?: boolean; canSendAndOpen?: boolean; canSendAttachments?: boolean;
          canReserveNativeAttachments?: boolean; maxNativeImageBytes?: number; items: CodexQueueReceipt[] }>(path, "GET", undefined, { signal });
        if (signal.aborted) return discovery;
        if (typeof result?.available !== "boolean" || !Array.isArray(result.items) || !result.items.every(validReceipt)) throw Error();
        available = eligible && result.available && !!globalThis.crypto?.subtle;
        canWithdrawOwnQueued = available && result.canWithdrawOwnQueued === true;
        if (!canWithdrawOwnQueued) withdrawable.clear();
        canSendAndOpen = available && result.canSendAndOpen === true;
        maxNativeImageBytes = Number.isSafeInteger(result.maxNativeImageBytes) && result.maxNativeImageBytes! > 0 ? result.maxNativeImageBytes! : 0;
        canSendAttachments = canSendAndOpen && result.canSendAttachments === true && maxNativeImageBytes > 0;
        canReserveNativeAttachments = canSendAttachments && result.canReserveNativeAttachments === true;
        discovery = available ? "ready" : "unavailable";
        const refreshed = new Set<string>();
        for (const row of result.items) {
          if (signal.aborted) return discovery;
          const id = row.requestId;
          if (busy.has(id) || revisions.get(id) !== seen.get(id)) {
            refreshed.add(id);
            if (canWithdrawOwnQueued) {
              const current = rows.get(id);
              if (current) setWithdrawalRevision(current);
              else withdrawable.delete(id);
            }
            continue;
          }
          if (!await adopt(row, signal)) {
            if (signal.aborted) return discovery;
            if (busy.has(id) || revisions.get(id) !== seen.get(id)) {
              refreshed.add(id);
              if (canWithdrawOwnQueued) {
                const current = rows.get(id);
                if (current) setWithdrawalRevision(current);
                else withdrawable.delete(id);
              }
            } else {
              withdrawable.delete(id);
            }
            continue;
          }
          refreshed.add(id);
          setWithdrawalRevision(row);
        }
        if (canWithdrawOwnQueued) {
          for (const current of rows.values()) {
            const id = current.requestId;
            if (!refreshed.has(id) && (busy.has(id) || revisions.get(id) !== seen.get(id))) {
              refreshed.add(id);
              setWithdrawalRevision(current);
            }
          }
          for (const id of [...withdrawable.keys()]) {
            if (!refreshed.has(id)) withdrawable.delete(id);
          }
        }
      } catch (error) {
        if (signal.aborted) return discovery;
        available = false; canWithdrawOwnQueued = false; withdrawable.clear(); canSendAndOpen = canSendAttachments = canReserveNativeAttachments = false;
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
      syncJournal();
      const known = [...rows.values()].find(row => (unsettled(row) || needsReview.has(row.requestId)) && knownContent.has(row.requestId) && row.text === text && sameQueueFiles(row.attachmentIds, ids));
      if (known || !hashes.size) return known;
      const digest = await fingerprint(scope, text, ids);
      return [...rows.values()].find(row => (unsettled(row) || needsReview.has(row.requestId)) && sameQueueDraft(hashes.get(row.requestId), digest));
    },
    async add(raw: string, files: readonly PublicAttachment[], ownsDraft: () => boolean, claimDraft: (requestId: string) => () => void, signal: AbortSignal) {
      const text = raw.trim();
      const ids = files.map(file => file.id);
      if (!available || preparation || (!text && !ids.length) || raw.length > 16000 || signal.aborted || ids.length && !canSendAttachments) return;
      const attempt: { requestId?: string } = {};
      preparation = attempt; emit();
      let requestId = "";
      try {
        const hash = await fingerprint(scope, text, ids);
        if (signal.aborted || !available || !ownsDraft() || ids.length && !canSendAttachments) return;
        syncJournal();
        const prior = [...rows.values()].find(row => (unsettled(row) || needsReview.has(row.requestId)) && (sameQueueDraft(hashes.get(row.requestId), hash) ||
          knownContent.has(row.requestId) && row.text === text && sameQueueFiles(row.attachmentIds, ids)));
        if (prior) { await check(prior, signal, true); return; }
        requestId = crypto.randomUUID();
        const pending: CodexQueueReceipt = { requestId, text, status: "pending", ...(ids.length ? {attachmentIds:ids} : {}) };
        if (ids.length) names.set(requestId, files.map(file => file.name));
        attempt.requestId = requestId;
        remember(requestId, hash); drafts.set(requestId, claimDraft(requestId)); busy.add(requestId); put(pending); emit();
        const result = canSendAndOpen
          ? await api<CodexQueueReceipt>(`/api/tasks/${threadId}/send`, "POST", { intent: "queue-and-open", requestId, text, ...(ids.length ? {attachments:ids} : {}) })
          : await api<CodexQueueReceipt>(path, "POST", { requestId, text });
        if (!ids.length && signal.aborted) return; // A reopened view owns recovery for an unseen response.
        if (rows.get(requestId)?.status === "accepted") return;
        if (!validReceipt(result) || !matches(result, pending)) throw Error();
        if (!ids.length && (unsettled(result) || document.visibilityState !== "visible")) needsReview.add(requestId);
        if (!await adopt(result)) throw Error();
        setWithdrawalRevision(result);
      } catch (error) {
        if (requestId && rows.get(requestId)?.status === "pending" && (ids.length || !signal.aborted)) {
          // The admission endpoint reserves before touching Codex. HTTP 400/403/404/409 reports an unadmitted request.
          const rejected = [400, 403, 404, 409, 413].includes((error as { status?: number })?.status ?? 0);
          if (!rejected && !ids.length) needsReview.add(requestId);
          put({ requestId, text, status: rejected ? "rejected" : "unknown", ...(ids.length ? {attachmentIds:ids} : {}) });
          if (rejected) { settledAt.set(requestId, Date.now()); remember(requestId); drafts.delete(requestId); }
        }
      } finally {
        if (preparation === attempt) preparation = null;
        if (!receiptReads.has(requestId)) busy.delete(requestId);
        emit();
      }
    },
  };
}

export function useCodexQueue(threadId: string, scope: string, eligible: boolean, online: boolean, trustedReadingScope?: string) {
  const view = useMemo(() => createQueueView(threadId, scope, trustedReadingScope), [threadId, scope, trustedReadingScope]);
  useEffect(() => view.watchJournal(), [view]);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController(); lifetime.current = controller;
    return () => controller.abort();
  }, [view]);
  const state = useSyncExternalStore(view.subscribe, view.get, view.get);
  const checkEcho = useMemo(() => (source: History | SavedTranscript) => {
    if (online && lifetime.current) view.checkEcho(source, lifetime.current.signal);
  }, [view, online]);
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
  const recover = [...state.withdrawals.values()].filter(unresolvedWithdrawal).map(row => `${row.originalRequestId}/${row.operationId}`).join(",");
  const recoveryBudget = useMemo(() => new Map<string, { attempts: number; at: number }>(), [view]);
  useEffect(() => {
    if (!online || !recover) return;
    const delays = [1200, 2400, 4800, 9600, 18000];
    const entries = recover.split(",").map(pair => pair.split("/"));
    for (const [, operationId] of entries) if (!recoveryBudget.has(operationId))
      recoveryBudget.set(operationId, { attempts:0, at:Date.now() + delays[0] });
    let active = true, read: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      clearTimeout(timer);
      if (!active || read || document.visibilityState !== "visible") return;
      const jobs = entries.filter(([id, op]) => {
        const current = view.get().withdrawals.get(id);
        return current?.operationId === op && unresolvedWithdrawal(current) && recoveryBudget.get(op)!.attempts < delays.length;
      }).sort((a,b) => recoveryBudget.get(a[1])!.at - recoveryBudget.get(b[1])!.at);
      if (!jobs.length) return;
      const [id, op] = jobs[0], budget = recoveryBudget.get(op)!;
      timer = setTimeout(async () => {
        if (!active || document.visibilityState !== "visible") return;
        const controller = new AbortController(); read = controller;
        try {
          // A POST or a manual read can still own the original request. Only
          // an actual automatic GET counts against this operation's budget.
          const sent = await view.checkWithdrawal(id,controller.signal,op);
          if (!active || controller.signal.aborted) return;
          if (sent) budget.attempts++;
          budget.at = Date.now() + (sent ? delays[budget.attempts] ?? 0 : 500);
        } finally {
          read = undefined;
          schedule();
        }
      }, Math.max(0, budget.at - Date.now()));
    }
    function visibility() {
      if (document.visibilityState !== "visible") { clearTimeout(timer); read?.abort(); }
      else schedule();
    }
    schedule();
    document.addEventListener("visibilitychange",visibility);
    return () => { active = false; clearTimeout(timer); read?.abort(); document.removeEventListener("visibilitychange",visibility); };
  }, [view, online, recover, recoveryBudget]);
  return { ...state, reportManualCheck: view.reportManualCheck, available: eligible && online && state.available, refresh: () => retryProbe.current(), hasOutstanding: view.hasOutstanding, matchUnknown: view.matchUnknown,
    claimVerifiedDraft:view.claimVerifiedDraft, finishReview:view.finishReview, observeEcho:view.observeEcho, checkEcho,
    observeWithdrawal:view.observeWithdrawal,
    withdraw: (id: string, revision: number) => { if (eligible && online && lifetime.current) void view.withdraw(id,revision,lifetime.current.signal); },
    checkWithdrawal: (id: string) => { if (online && lifetime.current) void view.checkWithdrawal(id,lifetime.current.signal); },
    add: async (text: string, files: readonly PublicAttachment[], owns: () => boolean, claimDraft: (requestId: string) => () => void) => {
      if (lifetime.current) await view.add(text, files, owns, claimDraft, lifetime.current.signal);
    },
    check: async (row: CodexQueueReceipt) => { if (lifetime.current) await view.check(row, lifetime.current.signal, true); } };
}
