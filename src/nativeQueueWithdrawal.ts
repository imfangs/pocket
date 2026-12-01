import { api } from "./api";
import { currentMachineId } from "./machineScope";

import { conflictingWithdrawal, unresolvedWithdrawal, validWithdrawal, type Withdrawal } from "./withdrawalReceipt.ts";
export { unresolvedWithdrawal, validWithdrawal, type Withdrawal } from "./withdrawalReceipt.ts";
export function createWithdrawals(threadId: string, scope: string, changed: () => void) {
  const machine = currentMachineId(), key = `pocket.native-withdraw.v1.${scope}`;
  const records = new Map<string, Withdrawal>(), busy = new Set<string>(), retired = new Set<string>();
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) || "[]");
    if (Array.isArray(saved)) for (const row of saved) {
      if (validWithdrawal(row, row?.originalRequestId)) records.set(row.originalRequestId, row);
    }
  } catch { /* The native list also returns the original operation identity. */ }
  function adopt(row: Withdrawal, latest = false) {
    if (retired.has(row.operationId)) return;
    const old = records.get(row.originalRequestId);
    if (old && old.operationId !== row.operationId) {
      if (!latest || unresolvedWithdrawal(old) || old.status === "withdrawn") return;
      retired.add(old.operationId);
    } else if (old && (conflictingWithdrawal(old) && !conflictingWithdrawal(row) ||
        !unresolvedWithdrawal(old) && old.status !== row.status && !conflictingWithdrawal(row))) return;
    if (old && old.operationId === row.operationId && old.status === row.status && old.code === row.code && old.turnId === row.turnId && old.nativeDeleteConfirmed === row.nativeDeleteConfirmed) return false;
    records.set(row.originalRequestId, { originalRequestId:row.originalRequestId, operationId:row.operationId, status:row.status,
      ...(row.code && {code:row.code}), ...(row.turnId && {turnId:row.turnId}), ...(row.nativeDeleteConfirmed && {nativeDeleteConfirmed:true}) });
    try {
      const all = [...records.values()];
      const saved = [...all.filter(unresolvedWithdrawal), ...all.filter(r => !unresolvedWithdrawal(r)).slice(-50)];
      if (saved.length) sessionStorage.setItem(key, JSON.stringify(saved)); else sessionStorage.removeItem(key);
    } catch { /* The server retains admitted withdrawal claims. */ }
    return true;
  }
  async function request(originalRequestId: string, revision: number | null, signal: AbortSignal, previousId?: string) {
    if (busy.has(originalRequestId) || signal.aborted || currentMachineId() !== machine) return false;
    const existing = records.get(originalRequestId);
    if (revision == null && (!existing || !unresolvedWithdrawal(existing) || previousId && previousId !== existing.operationId)) return false;
    if (revision != null && existing && (unresolvedWithdrawal(existing) || existing.status === "withdrawn" || previousId !== existing.operationId)) return false;
    const operationId = revision == null ? existing!.operationId : crypto.randomUUID();
    const claim: Withdrawal = revision == null ? existing! : { originalRequestId, operationId, status:"pending" };
    if (revision != null && existing) { retired.add(existing.operationId); records.delete(originalRequestId); }
    const base = `/api/tasks/${threadId}/codex-queue/${originalRequestId}`;
    busy.add(originalRequestId); adopt(claim); changed();
    try {
      const reply = revision == null
        ? await api<unknown>(`${base}/withdrawals/${operationId}`, "GET", undefined, {signal})
        : await api<unknown>(`${base}/withdraw`, "POST", { operationId, expectedRevision:revision }, {signal});
      if (!signal.aborted && currentMachineId() === machine && validWithdrawal(reply, originalRequestId) && reply.operationId === operationId)
        adopt(reply);
      else if (!signal.aborted && currentMachineId() === machine) adopt({ ...claim, status:"unknown" });
    } catch {
      if (!signal.aborted && currentMachineId() === machine) adopt({ ...claim, status:"unknown" });
    }
    finally { busy.delete(originalRequestId); changed(); }
    return true;
  }
  return { records, busy, adopt, request };
}
