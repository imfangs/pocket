import { formatDate, t } from "./i18n";
import type { History, RecordedTurn, SavedTranscript } from "./conversationFeed";

const statuses = { started: "轮次开始", activity: "任务有活动", completed: "轮次完成", failed: "轮次失败", interrupted: "轮次中断" };
const actions = { message: "回复已更新", command: "命令执行结束", tool: "工具调用结束", file: "文件改动已记录", delegation: "子任务有更新" };

export default function RecordedTurnStatus({ history, transcript }: { history: History | null; transcript: SavedTranscript | null }) {
  if (history && history.source !== "rollout") return null;
  const saved = !history || transcript && transcript.checkedAt > history.checkedAt ? transcript : history;
  const item: RecordedTurn | undefined = saved?.recordedTurn;
  if (!saved || !item || typeof item.turnId !== "string" || !item.turnId.trim() ||
      !Object.hasOwn(statuses, item.status) || !Number.isSafeInteger(item.at) || item.at <= 0 || item.at > saved.checkedAt) return null;
  const date = new Date(item.at);
  if (!Number.isFinite(date.getTime())) return null;
  const today = new Date(), sameDay = date.toDateString() === today.toDateString();
  const label = item.status === "activity" && item.action && Object.hasOwn(actions, item.action) ? actions[item.action] : statuses[item.status];
  const clock = formatDate(date, { ...(date.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
    ...(!sameDay ? { month: "short", day: "numeric" } : {}), hour: "2-digit", minute: "2-digit" });
  return <p className="recorded-turn-status">
    {t("最近记录")} · <time dateTime={date.toISOString()} title={formatDate(date)}>{clock}</time> · {t(label)}
  </p>;
}
