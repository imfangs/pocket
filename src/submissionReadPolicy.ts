import type { SubmittedQuery, SubmittedQueryReceipt, SubmittedQueryStore } from "./submittedQueries";

export const unknownReceiptReadIntervalMs = 10000;
const terminal = new Set(["accepted", "rejected", "not_found", "cancelled", "not_queued"]);
type ReadEntry = Pick<SubmittedQuery, "requestId" | "status" | "dismissed" | "echoed">;

// This is page-local read pacing, never a submission owner or a retry queue.
export function createSubmissionReadPolicy(now = () => performance.now()) {
  let scope: string | null = null;
  const lastRead = new Map<string, number>();
  const reset = () => { scope = null; lastRead.clear(); };
  const changeScope = (threadId: string) => { if (scope !== threadId) { reset(); scope = threadId; } };
  return {
    reset,
    observe(threadId: string, entries: readonly ReadEntry[]) {
      changeScope(threadId);
      const retained = new Set(entries.filter(entry => !entry.dismissed && !entry.echoed && !terminal.has(entry.status)).map(entry => entry.requestId));
      for (const requestId of lastRead.keys()) if (!retained.has(requestId)) lastRead.delete(requestId);
    },
    claimUnknown(threadId: string, requestId: string, manual = false) {
      changeScope(threadId);
      const current = now(), previous = lastRead.get(requestId);
      if (!manual && previous !== undefined && current - previous < unknownReceiptReadIntervalMs) return false;
      lastRead.set(requestId, current);
      return true;
    },
  };
}

type ReceiptGet = (path: string, method: "GET", body: undefined, options: { signal: AbortSignal }) => Promise<SubmittedQueryReceipt>;

// Only the existing original receipt route is used. Missing evidence from a
// passive read cannot turn an unknown submission into permission to resend it.
export async function readOriginalSubmissionReceipt(threadId: string, requestId: string, submissions: SubmittedQueryStore,
  request: ReceiptGet, options: { signal: AbortSignal; automatic?: boolean }) {
  options.signal.throwIfAborted();
  const wasUnknown = submissions.getThread(threadId).some(entry => entry.requestId === requestId && entry.status === "unknown");
  const receipt = await request(`/api/tasks/${threadId}/messages/${requestId}`, "GET", undefined, { signal: options.signal });
  options.signal.throwIfAborted();
  if (receipt.requestId !== requestId) throw new Error("回执与这条消息不匹配，请重新核对。");
  if (options.automatic) {
    const current = submissions.getThread(threadId).find(entry => entry.requestId === requestId);
    if (!current || current.dismissed || current.echoed || current.status === "cancelled") return null;
    if (receipt.status === "not_found" && (wasUnknown || current.status === "unknown")) return null;
  }
  // The store retains original POST ownership and terminal acceptance priority.
  submissions.receipt(threadId, receipt);
  return receipt;
}
