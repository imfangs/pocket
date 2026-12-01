import { api } from "./api";
import { currentMachineId } from "./machineScope";

import { conflictingWithdrawal, unresolvedWithdrawal, validWithdrawal, type DisplayWithdrawal, type Withdrawal } from "./withdrawalReceipt.ts";
export { unresolvedWithdrawal, validWithdrawal, type Withdrawal } from "./withdrawalReceipt.ts";
export function createWithdrawals(threadId: string, scope: string, changed: () => void) {
  const machine = currentMachineId(), key = `pocket.native-withdraw.v1.${scope}`;
  const records = new Map<string, DisplayWithdrawal>(), busy = new Set<string>(), retired = new Set<string>();
  const confirmed = new Set<string>();
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) || "[]");
    if (Array.isArray(saved)) for (const row of saved) {
      if (!validWithdrawal(row, row?.originalRequestId)) continue;
      records.set(row.originalRequestId, row);
      if ("confirmedByServer" in row && row.confirmedByServer === true) confirmed.add(row.operationId);
    }
  } catch { /* The native list also returns the original operation identity. */ }
  function adopt(row: Withdrawal, source: "local" | "operation" | "original" = "original") {
    if (retired.has(row.operationId)) return false;
    const old = records.get(row.originalRequestId);
    let unresolvedLocalAttemptId = old?.unresolvedLocalAttemptId;
    if (old && old.operationId !== row.operationId) {
      // Only the original-message route proves which operation occupied this
      // slot. An unacknowledged local UUID is not evidence of admission.
      if (source !== "original" || old.expectedRevision == null || row.expectedRevision == null ||
          row.expectedRevision < old.expectedRevision ||
          row.expectedRevision === old.expectedRevision && confirmed.has(old.operationId)) return false;
      if (!confirmed.has(old.operationId) && unresolvedWithdrawal(old)) unresolvedLocalAttemptId ??= old.operationId;
      retired.add(old.operationId);
    } else if (old) {
      if (old.expectedRevision != null && row.expectedRevision != null && row.expectedRevision !== old.expectedRevision) return false;
      if (conflictingWithdrawal(old) && !conflictingWithdrawal(row) ||
          !unresolvedWithdrawal(old) && old.status !== row.status && !conflictingWithdrawal(row)) return false;
    }
    const revision = row.expectedRevision ?? (old?.operationId === row.operationId ? old.expectedRevision : undefined);
    const newProof = source !== "local" && !confirmed.has(row.operationId);
    if (source !== "local") confirmed.add(row.operationId);
    if (old && !newProof && old.operationId === row.operationId && old.status === row.status && old.code === row.code &&
        old.turnId === row.turnId && old.nativeDeleteConfirmed === row.nativeDeleteConfirmed && old.expectedRevision === revision) return false;
    records.set(row.originalRequestId, { originalRequestId:row.originalRequestId, operationId:row.operationId, status:row.status,
      ...(revision !== undefined && {expectedRevision:revision}), ...(unresolvedLocalAttemptId && {unresolvedLocalAttemptId}),
      ...(row.code && {code:row.code}), ...(row.turnId && {turnId:row.turnId}), ...(row.nativeDeleteConfirmed && {nativeDeleteConfirmed:true}) });
    try {
      const all = [...records.values()];
      const saved = [...all.filter(unresolvedWithdrawal), ...all.filter(r => !unresolvedWithdrawal(r)).slice(-50)];
      if (saved.length) sessionStorage.setItem(key, JSON.stringify(saved.map(r => ({ ...r, ...(confirmed.has(r.operationId) && {confirmedByServer:true}) })))); else sessionStorage.removeItem(key);
    } catch { /* The server retains admitted withdrawal claims. */ }
    return true;
  }
  async function request(originalRequestId: string, revision: number | null, signal: AbortSignal, previousId?: string) {
    if (busy.has(originalRequestId) || signal.aborted || currentMachineId() !== machine) return false;
    const existing = records.get(originalRequestId);
    if (revision == null && (!existing || !unresolvedWithdrawal(existing) || previousId && previousId !== existing.operationId)) return false;
    if (revision != null && existing && (unresolvedWithdrawal(existing) || existing.status === "withdrawn" || previousId !== existing.operationId)) return false;
    const operationId = revision == null ? existing!.operationId : crypto.randomUUID();
    const claim: Withdrawal = revision == null ? existing! : { originalRequestId, operationId, expectedRevision:revision!, status:"pending" };
    if (revision != null && existing) { retired.add(existing.operationId); records.delete(originalRequestId); }
    const base = `/api/tasks/${threadId}/codex-queue/${originalRequestId}`;
    busy.add(originalRequestId); adopt(claim,"local"); changed();
    let checkOriginal = false;
    try {
      const reply = revision == null
        ? await api<unknown>(`${base}/withdrawals/${operationId}`, "GET", undefined, {signal})
        : await api<unknown>(`${base}/withdraw`, "POST", { operationId, expectedRevision:revision }, {signal});
      if (!signal.aborted && currentMachineId() === machine && validWithdrawal(reply, originalRequestId) && reply.operationId === operationId)
        adopt(reply,"operation");
      else if (!signal.aborted && currentMachineId() === machine) adopt({ ...claim, status:"unknown" },"local");
    } catch (error) {
      const status = (error as {status?: number})?.status;
      checkOriginal = revision == null ? status === 404 : status === 409;
      if (!signal.aborted && currentMachineId() === machine) adopt({ ...claim, status:"unknown" },"local");
    }
    finally { busy.delete(originalRequestId); changed(); }
    return checkOriginal ? "check-original" : true;
  }
  return { records, busy, adopt, request };
}
