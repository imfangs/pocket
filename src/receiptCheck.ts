export type ManualReceiptCheck = "checking" | "absent_without_echo" | "pending" | "unknown" | "native_queued" | "missing" | "failed" | "mismatch";
export type ReceiptCheckReporter = (requestId: string, result: ManualReceiptCheck | undefined) => void;

export class ReceiptMismatchError extends Error {
  constructor(message = "回执与原消息不匹配，请稍后再核对。") {
    super(message);
    this.name = "ReceiptMismatchError";
  }
}

export function manualReceiptFailure(error: unknown): ManualReceiptCheck {
  if (error instanceof ReceiptMismatchError) return "mismatch";
  return (error as { status?: number } | null)?.status === 404 ? "missing" : "failed";
}

// The Mac returns this exact body when there is no dispatch record for the original ID.
export function isMissingOriginalReceipt(receipt: unknown, requestId: string): boolean {
  return !!receipt && typeof receipt === "object" && Object.keys(receipt).length === 2 &&
    "requestId" in receipt && receipt.requestId === requestId && "status" in receipt && receipt.status === "not_found";
}

// The caller owns verification of the receipt and its attachment manifest before returning it here.
export async function withManualNativeCheck<T extends { status: string; nativeStatus?: string }>(
  requestId: string, read: () => Promise<T | null | undefined | void>, report: ReceiptCheckReporter,
): Promise<T | null | undefined> {
  report(requestId, "checking");
  let receipt;
  try {
    receipt = await read();
    if (receipt && ("requestId" in receipt && receipt.requestId !== requestId ||
        receipt.status === "not_found" && !isMissingOriginalReceipt(receipt, requestId))) throw new ReceiptMismatchError();
  } catch (error) {
    report(requestId, manualReceiptFailure(error));
    return undefined;
  }
  const status = receipt?.nativeStatus;
  if (receipt?.status === "not_found") report(requestId, "missing");
  else if (status === "pending" || status === "unknown" || status === "native_queued") report(requestId, status);
  else report(requestId, undefined);
  return receipt === undefined ? undefined : receipt;
}
