import { t } from "./i18n";
import { conflictingWithdrawal, unresolvedWithdrawal, type DisplayWithdrawal } from "./withdrawalReceipt";
import type { ManualReceiptCheck } from "./receiptCheck";

export const nativeQueueLabels = {
  pending: "正在提交到 Codex 队列", native_queued: "已加入 Codex 队列，等待桌面接收",
  unknown: "Codex 队列回执待核对", accepted: "原会话已接收", rejected: "未加入 Codex 队列",
} as const;

// A failed withdrawal settles that operation only. Keep the independent
// delivery receipt readable until its original send is confirmed.
export function showsOriginalReceipt(receipt?: DisplayWithdrawal) {
  return !receipt || !receipt.unresolvedLocalAttemptId && !receipt.nativeDeleteConfirmed && receipt.code !== "already_consumed" &&
    (receipt.status === "not_dispatched" || receipt.status === "not_removed");
}
const checkFeedback: Record<ManualReceiptCheck, string> = {
  checking: "正在核对原消息…",
  absent_without_echo: "本次核对时，Codex 待发队列中已没有这条消息，尚未查到对应的执行记录。",
  pending: "已核对，入队请求仍在处理中。",
  native_queued: "已核对，已有入队回执，原会话是否收到仍待确认。",
  unknown: "已核对，仍无法确认原会话是否收到这条消息。",
  missing: "暂未查到新的回执，可以稍后再核对。",
  mismatch: "回执与原消息不匹配，请稍后再核对。",
  failed: "这次未能核对回执，可以重试。",
};
export function ReceiptCheckFeedback({ result, status, withdrawal }: {
  result?: ManualReceiptCheck; status?: keyof typeof nativeQueueLabels; withdrawal?: DisplayWithdrawal;
}) {
  const show = result && (result !== "absent_without_echo" || status === "unknown" && !withdrawal) && showsOriginalReceipt(withdrawal) && status !== "accepted" && status !== "rejected" &&
    (result !== "pending" && result !== "unknown" && result !== "native_queued" || result === status);
  return <small role="status" aria-atomic="true">{show && t(checkFeedback[result])}</small>;
}
export function OriginalReceiptAfterWithdrawal({ receipt, status, disabled, check }: {
  receipt?: DisplayWithdrawal; status?: keyof typeof nativeQueueLabels; disabled: boolean; check: () => void;
}) {
  if (!status || !receipt || !showsOriginalReceipt(receipt)) return null;
  return <>
    <span role="status">{t(nativeQueueLabels[status])}</span>
    {status !== "accepted" && status !== "rejected" &&
      <button type="button" disabled={disabled} onClick={check}>{t("核对原消息")}</button>}
  </>;
}

export type WithdrawalAction = {
  receipt?: DisplayWithdrawal; canWithdraw: boolean; disabled: boolean; activate: () => void;
};
export type WithdrawalFor = (requestId: string) => WithdrawalAction | undefined;

export function withdrawalLabel(receipt?: DisplayWithdrawal) {
  if (!receipt) return undefined;
  if (receipt.status === "withdrawn") return receipt.unresolvedLocalAttemptId ? t("原消息已撤回") : t("已撤回");
  if (receipt.status === "pending") return t("正在撤回…");
  if (conflictingWithdrawal(receipt)) return t("原会话已接收这条消息，撤回回执与原消息冲突");
  if (receipt.status === "unknown") return t("撤回结果待核对");
  if (receipt.status === "not_removed" && receipt.code === "already_consumed") return t("原会话已接收，未能撤回");
  return receipt.status === "not_dispatched" ? t("未提交撤回") : t("未撤回");
}
export function QueueWithdrawalAction({ action }: { action?: WithdrawalAction }) {
  if (!action || !action.canWithdraw && action.receipt && !unresolvedWithdrawal(action.receipt)) return null;
  return <button type="button" disabled={action.disabled} onClick={action.activate}>
    {action.receipt && unresolvedWithdrawal(action.receipt) ? t("核对撤回") : t("撤回")}
  </button>;
}
