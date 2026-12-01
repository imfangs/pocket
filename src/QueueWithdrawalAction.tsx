import { t } from "./i18n";
import { conflictingWithdrawal, unresolvedWithdrawal, type DisplayWithdrawal } from "./withdrawalReceipt";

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
