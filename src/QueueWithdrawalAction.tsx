import { t } from "./i18n";
import { conflictingWithdrawal, unresolvedWithdrawal, type DisplayWithdrawal } from "./withdrawalReceipt";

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
