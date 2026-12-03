import { formatDate, t } from "./i18n";
import type { ListRecordedActivity } from "./listActivityCache";
import { formatActivityTime } from "./threadTime";
import type { History, RecordedTurn, SavedTranscript } from "./conversationFeed";

const statuses = { started: "轮次开始", activity: "任务有活动", completed: "轮次完成", failed: "轮次失败", interrupted: "轮次中断" };
const actions = { message: "回复已更新", command: "命令执行结束", tool: "工具调用结束", file: "文件改动已记录", delegation: "子任务有更新" };

export default function RecordedTurnStatus({ history, transcript, activity }: { history: History | null; transcript: SavedTranscript | null; activity?: ListRecordedActivity }) {
  if (history && history.source !== "rollout") return null;
  const saved = !history || transcript && transcript.checkedAt > history.checkedAt ? transcript : history;
  const candidate: RecordedTurn | undefined = saved?.recordedTurn;
  const item = saved && candidate && typeof candidate.turnId === "string" && candidate.turnId.trim() &&
    Object.hasOwn(statuses, candidate.status) && Number.isSafeInteger(candidate.at) && candidate.at > 0 && candidate.at <= saved.checkedAt
    ? candidate : undefined;
  const current = activity?.recent && (!item || (activity.turnId === item.turnId
    ? item.status === "activity" || item.status === "started" : activity.at > item.at));
  if (!item && !current) return null;
  const at = current ? Math.max(item?.at ?? 0, activity.at) : item!.at;
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  const useDetailAction = item && at === item.at && (!current || item.turnId === activity.turnId);
  const label = useDetailAction ? item.status === "activity" && item.action && Object.hasOwn(actions, item.action)
    ? actions[item.action] : statuses[item.status] : statuses.activity;
  return <p className="recorded-turn-status" data-recent-activity={current || undefined}>
    {current ? t("运行中 · 最近活动") : t("最近记录")} · <time dateTime={date.toISOString()} title={formatDate(date)}>{formatActivityTime(at)}</time> · {t(label)}
  </p>;
}
