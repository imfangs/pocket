import type { NativeWithdrawalReceipt } from "../shared/submission-contracts";
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value);
const statuses = ["pending", "withdrawn", "not_removed", "unknown", "not_dispatched"] as const;
export type Withdrawal = NativeWithdrawalReceipt & { nativeDeleteConfirmed?: boolean };
// A competing operation can settle the original message even though this tab
// never received an acknowledgement for its own operation.
export type DisplayWithdrawal = Withdrawal & { unresolvedLocalAttemptId?: string };
export const conflictingWithdrawal = (row?: Withdrawal) => row?.status === "unknown" && row.code === "conflicting_native_receipt" &&
  row.nativeDeleteConfirmed === true && uuid(row.turnId);
export function validWithdrawal(value: unknown, id: string): value is Withdrawal {
  const row = value as Withdrawal | null;
  return !!row && row.originalRequestId === id && uuid(id) && uuid(row.operationId) && row.operationId.toLowerCase() !== id.toLowerCase() && statuses.includes(row.status) &&
    (row.expectedRevision === undefined || Number.isSafeInteger(row.expectedRevision) && row.expectedRevision >= 0) &&
    (row.nativeDeleteConfirmed == null || typeof row.nativeDeleteConfirmed === "boolean") &&
    (row.code == null || typeof row.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(row.code)) && (row.turnId == null || uuid(row.turnId));
}
export const unresolvedWithdrawal = (row: Withdrawal) => row.status === "pending" || row.status === "unknown";
