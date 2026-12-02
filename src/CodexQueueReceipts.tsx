import { OriginalReceiptAfterWithdrawal, nativeQueueLabels, QueueWithdrawalAction, ReceiptCheckFeedback, withdrawalLabel, type WithdrawalFor } from "./QueueWithdrawalAction";
import { useEffect, useState } from "react";
import { t } from "./i18n";
import type { Message } from "./conversationFeed";
import { sameQueueFiles, type CodexQueueReceipt } from "./codexQueue";
import type { ManualReceiptCheck } from "./receiptCheck";

const feedbackMs = 10000;
export function CodexQueueReceipts({ withdrawalFor, items, messages, attachmentNames, busy, manualChecks, settledAt, needsReview, finishReview, online, canOpenOnMac, check }: {
  withdrawalFor?: WithdrawalFor; needsReview: ReadonlySet<string>; finishReview: (id: string) => void;
  items: readonly CodexQueueReceipt[]; messages: readonly Message[]; busy: ReadonlySet<string>;
  attachmentNames: ReadonlyMap<string, readonly string[]>;
  manualChecks: ReadonlyMap<string, ManualReceiptCheck>; settledAt: ReadonlyMap<string, number>; online: boolean; canOpenOnMac: boolean;
  check: (item: CodexQueueReceipt) => Promise<void>;
}) {
  const [, expire] = useState(0);
  const now = Date.now(), expiry = Math.min(...[...settledAt.values()].map(at => at + feedbackMs).filter(at => at > now));
  useEffect(() => {
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => expire(value => value + 1), Math.max(0, expiry - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [expiry]);
  const recent = (item: CodexQueueReceipt) => (settledAt.get(item.requestId) ?? 0) + feedbackMs > now;
  // Successful receipts from a previous visit stay on the Mac; don't append a second chat history.
  const visible = items.filter(item => {
    if (withdrawalFor?.(item.requestId)?.receipt) return true;
    if (needsReview.has(item.requestId)) return true;
    if (item.status !== "accepted") return item.status !== "rejected" || recent(item);
    return recent(item) && !messages.some(message => message.role === "user" && !message.truncated &&
      message.clientMessageId === item.requestId && message.text.trim() === item.text && item.turnId && message.turnId === item.turnId &&
      sameQueueFiles(item.attachmentIds, message.attachments?.map(file => file.id)));
  });
  const rejected = items.filter(item => item.status === "rejected" && !!item.text && !recent(item));
  if (!visible.length && !rejected.length) return null;
  return <section className="codex-queue-receipts" aria-label={t("Codex 队列回执")}>
    {visible.map(item => {
      const withdraw = withdrawalFor?.(item.requestId);
      return <div key={item.requestId} className="codex-queue-receipt" data-codex-request={item.requestId}>
      {item.text && !messages.some(message => message.role === "user" && message.clientMessageId === item.requestId) && <p dir="auto">{item.text}</p>}
      {!!item.attachmentIds?.length && <small dir="auto">{attachmentNames.has(item.requestId)
        ? t("发送到 Codex 的附件 · {{names}}", {names:attachmentNames.get(item.requestId)!.join("、")})
        : t("发送到 Codex 的附件 · {{count}} 个", {count:item.attachmentIds.length})}</small>}
      <div><span role="status">{withdrawalLabel(withdraw?.receipt) ?? t(nativeQueueLabels[item.status])}</span>
        <QueueWithdrawalAction action={withdraw} />
        <OriginalReceiptAfterWithdrawal receipt={withdraw?.receipt} status={item.status}
          disabled={!online || busy.has(item.requestId)} check={() => void check(item)} />
        {needsReview.has(item.requestId) && (item.status === "accepted" || item.status === "native_queued") &&
          <button type="button" onClick={() => finishReview(item.requestId)}>{t("完成核对")}</button>}
        {!withdraw?.receipt && item.status !== "accepted" && item.status !== "rejected" && <button type="button" disabled={!online || busy.has(item.requestId)}
          onClick={() => { void check(item); }}>{t("核对状态")}</button>}
      </div>
      {!withdraw?.receipt && item.status === "native_queued" && item.openStatus && ["unknown", "skipped", "not_attempted"].includes(item.openStatus) &&
        <small>{canOpenOnMac ? t("点会话标题，在「会话信息」中选「在 Mac 打开」。无需重发。")
          : t("尚未确认打开。可在所选 Mac 打开原会话取件，无需重发。")}</small>}
      <ReceiptCheckFeedback result={manualChecks.get(item.requestId)} status={item.status} withdrawal={withdraw?.receipt} />
    </div>; })}
    {rejected.length > 0 && <details className="codex-queue-receipt"><summary>{t("未入队的消息（{{count}}）", { count: rejected.length })}</summary>
      {rejected.map(item => <p dir="auto" key={item.requestId}>{item.text}</p>)}
    </details>}
  </section>;
}
