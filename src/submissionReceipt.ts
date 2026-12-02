import type { AttachmentUploadManifestEntry } from "../shared/submission-contracts";
import type { Withdrawal } from "./withdrawalReceipt.ts";
import type { PublicAttachment } from "./attachmentTypes";
import { validateAttachment } from "./attachments.ts";
import { ReceiptMismatchError } from "./receiptCheck.ts";

export type NativeUploadDelivery = { withdrawal?: Withdrawal; nativeDelivery?: "queue-and-open"; nativeStatus?: "pending" | "unknown" | "native_queued" | "accepted" | "rejected" };
export type SubmissionReceipt = NativeUploadDelivery & {
  requestId: string;
  turnId?: string | null;
  expectedTurnId?: string;
  submittedTextSha256?: string;
  status: import("../shared/submission-contracts").SubmissionStatus;
  code?: string;
  queueRevision?: number;
  uploadProgress?: import("./submittedQueries").AttachmentUploadProgress;
  attachmentUploads?: readonly (import("./submittedQueries").AttachmentUploadDescriptor & { attachment?: import("./attachments").PublicAttachment })[];
};

type PinnedIntent = { requestId: string; expectedTurnId?: string; submittedTextSha256?: string };
export function verifyPinnedReceipt(intent: PinnedIntent, receipt: PinnedIntent & { status: string; turnId?: string | null }) {
  if (!intent.expectedTurnId) return;
  if (receipt.requestId !== intent.requestId || receipt.expectedTurnId !== intent.expectedTurnId ||
      !intent.submittedTextSha256 || receipt.submittedTextSha256 !== intent.submittedTextSha256 ||
      !["pending", "accepted", "rejected", "unknown"].includes(receipt.status) ||
      (receipt.status === "accepted" ? receipt.turnId !== intent.expectedTurnId : receipt.turnId != null)) throw new ReceiptMismatchError();
}

type UploadReceiptIdentity = Pick<SubmissionReceipt, "nativeDelivery" | "nativeStatus" | "turnId" | "attachmentUploads" | "uploadProgress" | "queueRevision"> & {status:string};
export function verifyNativeUploadReceipt(threadId: string, delivery: NativeUploadDelivery["nativeDelivery"], files: readonly AttachmentUploadManifestEntry[] | undefined, receipt: UploadReceiptIdentity, knownAttachments?: readonly PublicAttachment[]) {
  if (!delivery || receipt.status === "not_found" && !receipt.nativeStatus) return;
  const manifest = receipt.attachmentUploads;
  if (receipt.nativeDelivery !== delivery || !files?.length || !Array.isArray(manifest) || manifest.length !== files.length ||
    !manifest.every((file, i) => file && file.id === files[i].id && file.name === files[i].name && file.size === files[i].size && file.mime === files[i].mime) ||
    receipt.status === "rejected" && !receipt.nativeStatus && !Number.isInteger(receipt.queueRevision) ||
    receipt.nativeStatus && (receipt.queueRevision != null || receipt.status !== (receipt.nativeStatus === "native_queued" ? "queued" : receipt.nativeStatus)) ||
    receipt.status === "accepted" && (receipt.nativeStatus !== "accepted" || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(receipt.turnId ?? "")))
    throw new ReceiptMismatchError("附件回执不匹配，请核对上传状态。");
  if (!receipt.nativeStatus) return;
  if (receipt.uploadProgress?.status !== "ready" || receipt.uploadProgress.total !== files.length || receipt.uploadProgress.uploaded !== files.length)
    throw new ReceiptMismatchError("附件回执不匹配，请核对上传状态。");
  return manifest.map((item, index) => {
    const file = item.attachment;
    if (item.status !== "uploaded" || !file || file.name !== item.name || (file.sourceSize ?? file.size) !== item.size ||
      knownAttachments?.some(known => known.id === item.id && (known.sha256 !== file.sha256 ||
        known.sourceSha256 !== undefined && known.sourceSha256 !== (file.sourceSha256 ?? file.sha256))))
      throw new ReceiptMismatchError("附件回执不匹配，请核对上传状态。");
    try { return validateAttachment(file, threadId, item.id, files[index]); }
    catch (error) { throw new ReceiptMismatchError(error instanceof Error ? error.message : undefined); }
  });
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason);return; }
    const abort = () => { clearTimeout(timer);signal.removeEventListener("abort", abort);reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort);resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

// This callback is a receipt GET, never the original POST. Unknown outcomes stop
// here and remain available for an explicit later check.
export async function waitForSubmission(
  initial: SubmissionReceipt,
  read: (signal: AbortSignal) => Promise<SubmissionReceipt>,
  signal: AbortSignal,
  options = { intervalMs: 1500, maxWaitMs: 65000 },
) {
  signal.throwIfAborted();
  let receipt = initial;
  const started = Date.now();
  while (receipt.status === "pending" && Date.now() - started < options.maxWaitMs) {
    await delay(options.intervalMs, signal);
    receipt = await read(AbortSignal.any([signal, AbortSignal.timeout(10000)]));
    signal.throwIfAborted();
    if (receipt.requestId !== initial.requestId) throw new ReceiptMismatchError("回执与当前消息不匹配，请重新核对。");
  }
  return receipt;
}
