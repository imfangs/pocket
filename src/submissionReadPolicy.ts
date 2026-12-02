import type { SubmittedQuery, SubmittedQueryReceipt, SubmittedQueryStore } from "./submittedQueries";
import { verifyNativeUploadReceipt, verifyPinnedReceipt } from "./submissionReceipt.ts";
import { isMissingOriginalReceipt, ReceiptMismatchError } from "./receiptCheck.ts";

export const unknownReceiptReadIntervalMs = 10000;
const terminal = new Set(["accepted", "rejected", "not_found", "cancelled", "not_queued"]);
type ReadEntry = Pick<SubmittedQuery, "requestId" | "status" | "dismissed" | "echoed">;

// This is page-local read pacing, never a submission owner or a retry queue.
export function createSubmissionReadPolicy(now = () => performance.now()) {
  let scope: string | null = null;
  const lastRead = new Map<string, number>();
  const nativeReads = new Map<string, {count:number; at:number}>();
  const reset = () => { scope = null; lastRead.clear(); nativeReads.clear(); };
  const changeScope = (threadId: string) => { if (scope !== threadId) { reset(); scope = threadId; } };
  return {
    reset,
    observe(threadId: string, entries: readonly ReadEntry[]) {
      changeScope(threadId);
      const retained = new Set(entries.filter(entry => !entry.dismissed && !entry.echoed && !terminal.has(entry.status)).map(entry => entry.requestId));
      for (const requestId of lastRead.keys()) if (!retained.has(requestId)) lastRead.delete(requestId);
      for (const requestId of nativeReads.keys()) if (!retained.has(requestId)) nativeReads.delete(requestId);
    },
    claimNative(threadId: string, requestId: string, status: NonNullable<SubmittedQuery["nativeStatus"]>) {
      if (status === "accepted" || status === "rejected") return false;
      changeScope(threadId);
      const previous = nativeReads.get(requestId), at = now();
      if (previous && (previous.count >= 2 || at - previous.at < unknownReceiptReadIntervalMs)) return false;
      nativeReads.set(requestId, {count:(previous?.count ?? 0) + 1, at});
      return true;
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
  const original = submissions.getThread(threadId).find(entry => entry.requestId === requestId);
  const wasUnknown = original?.status === "unknown";
  const search = original?.nativeDelivery && !options.automatic ? "?depth=deep" : "";
  const receipt = await request(`/api/tasks/${threadId}/messages/${requestId}${search}`, "GET", undefined, { signal: options.signal });
  options.signal.throwIfAborted();
  if (receipt?.requestId !== requestId) throw new ReceiptMismatchError("回执与这条消息不匹配，请重新核对。");
  const current = submissions.getThread(threadId).find(entry => entry.requestId === requestId);
  if (current?.expectedTurnId) {
    if (isMissingOriginalReceipt(receipt, requestId)) return options.automatic ? null : receipt;
    verifyPinnedReceipt(current, receipt);
  }
  if (current?.nativeStatus && !receipt.nativeStatus) {
    if (isMissingOriginalReceipt(receipt, requestId)) return options.automatic ? null : receipt;
    throw new ReceiptMismatchError("附件回执不匹配，请核对上传状态。");
  }
  const files = verifyNativeUploadReceipt(threadId, current?.nativeDelivery, current?.attachmentUploads, receipt, current?.attachments);
  if (options.automatic) {
    if (!current || current.dismissed || current.echoed || current.status === "cancelled") return null;
    if (receipt.status === "not_found" && (wasUnknown || current.status === "unknown")) return null;
  }
  // The store retains original POST ownership and terminal acceptance priority.
  if (files) submissions.updateUpload(threadId, requestId, { attachments:files, descriptors:receipt.attachmentUploads, progress:receipt.uploadProgress });
  submissions.receipt(threadId, receipt);
  return receipt;
}
