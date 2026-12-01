import type { AttachmentUploadManifestEntry } from "../shared/submission-contracts";
import type { Withdrawal } from "./withdrawalReceipt.ts";
import { validateAttachment } from "./attachments.ts";

export type NativeUploadDelivery = { withdrawal?: Withdrawal; nativeDelivery?: "queue-and-open"; nativeStatus?: "pending" | "unknown" | "native_queued" | "accepted" | "rejected" };
export type SubmissionReceipt = NativeUploadDelivery & {
  requestId: string;
  turnId?: string | null;
  status: import("../shared/submission-contracts").SubmissionStatus;
  code?: string;
  queueRevision?: number;
  uploadProgress?: import("./submittedQueries").AttachmentUploadProgress;
  attachmentUploads?: readonly (import("./submittedQueries").AttachmentUploadDescriptor & { attachment?: import("./attachments").PublicAttachment })[];
};

type UploadReceiptIdentity = Pick<SubmissionReceipt, "nativeDelivery" | "nativeStatus" | "turnId" | "attachmentUploads" | "uploadProgress" | "queueRevision"> & {status:string};
export function verifyNativeUploadReceipt(threadId: string, delivery: NativeUploadDelivery["nativeDelivery"], files: readonly AttachmentUploadManifestEntry[] | undefined, receipt: UploadReceiptIdentity) {
  if (!delivery || receipt.status === "not_found" && !receipt.nativeStatus) return;
  const manifest = receipt.attachmentUploads;
  if (receipt.nativeDelivery !== delivery || !files?.length || manifest?.length !== files.length ||
    !manifest.every((file, i) => file.id === files[i].id && file.name === files[i].name && file.size === files[i].size && file.mime === files[i].mime) ||
    receipt.status === "rejected" && !receipt.nativeStatus && !Number.isInteger(receipt.queueRevision) ||
    receipt.nativeStatus && (receipt.queueRevision != null || receipt.status !== (receipt.nativeStatus === "native_queued" ? "queued" : receipt.nativeStatus)) ||
    receipt.status === "accepted" && (receipt.nativeStatus !== "accepted" || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(receipt.turnId ?? "")))
    throw new Error("附件回执不匹配，请核对上传状态。");
  if (!receipt.nativeStatus) return;
  if (receipt.uploadProgress?.status !== "ready" || receipt.uploadProgress.total !== files.length || receipt.uploadProgress.uploaded !== files.length)
    throw new Error("附件回执不匹配，请核对上传状态。");
  return manifest.map((item, index) => {
    const file = item.attachment;
    if (item.status !== "uploaded" || !file || file.name !== item.name || (file.sourceSize ?? file.size) !== item.size)
      throw new Error("附件回执不匹配，请核对上传状态。");
    return validateAttachment(file, threadId, item.id, files[index]);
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
    if (receipt.requestId !== initial.requestId) throw new Error("回执与当前消息不匹配，请重新核对。");
  }
  return receipt;
}
