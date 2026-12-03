import type { History, SavedTranscript } from "./conversationFeed";
import { conversationIsWorking } from "./conversationWorking.ts";
import { taskStatusMap, type TaskStatus, type TaskStatusResponse, type TaskStatusesView } from "./taskStatuses.ts";
import type { Thread } from "./types";

// Page-local list presentation only. Neither runtime permissions nor detail
// animations receive this projection, and no cached timestamp becomes a clock.
export const listActivityCacheLimit = 128;
export const recentActivityWindowMs = 180_000;
export type ListRecordedActivity = { at: number; turnId: string; recent: boolean };
type ActivitySample = { at: number; turnId: string; expiresAt: number };
type ConfirmedStatus = Exclude<TaskStatus, "unknown">;
type Observation = { checkedAt: number; confirmed?: ConfirmedStatus; latestTurnId?: string };
type NativeListHistory = History & { pocketContent?: { scope?: string } | null };
export type NativeListObservation = (threadId: string, history: NativeListHistory | SavedTranscript, requestedAt: number) => void;

export function createListActivityCache(machine: string | null, scope?: string, now: () => number = () => performance.now()) {
  const enabled = !!machine && !!scope && scope !== "unknown";
  const observations = new Map<string, Observation>();
  // The current accepted collection is a full read snapshot, not bounded
  // fallback memory. Its per-row facts also survive a server-cache replay.
  let freshFacts = new Map<string, Observation>();
  let eligible = new Set<string>(), freshStates = new Map<string, TaskStatus>();
  const carriedRunning = new Set<string>();
  const recordedEnds = new Map<string, { at: number; turnId: string }>();
  const activitySamples = new Map<string, ActivitySample>();
  let serverClock = 0, clockReceivedAt = now();
  let collectionAt = -Infinity, discardedThrough = -Infinity, collectionStale = false;
  const newer = (first?: Observation, second?: Observation) => !first ? second
    : !second || first.checkedAt >= second.checkedAt ? first : second;
  const remember = (threadId: string, status: TaskStatus, checkedAt: number, floor = discardedThrough,
    previous = newer(observations.get(threadId), freshFacts.get(threadId)), latestTurnId?: string) => {
    // An unknown read is a failed attempt, not a newer confirmed state. It
    // cannot prevent an intervening explicit idle/waiting fact from arriving.
    if (status === "unknown") return !previous || checkedAt >= previous.checkedAt;
    if (!previous && checkedAt <= floor || previous && checkedAt < previous.checkedAt) return false;
    if (
      previous && checkedAt === previous.checkedAt && status !== previous.confirmed) return false;
    observations.delete(threadId);
    observations.set(threadId, { checkedAt, confirmed: status, ...(latestTurnId ? { latestTurnId } : {}) });
    while (observations.size > listActivityCacheLimit) {
      // Keep known activity for weak-network fallback ahead of idle records.
      const oldest = [...observations].sort((a, b) => Number(a[1].confirmed !== "idle") - Number(b[1].confirmed !== "idle")
        || a[1].checkedAt - b[1].checkedAt)[0];
      discardedThrough = Math.max(discardedThrough, oldest[1].checkedAt);
      observations.delete(oldest[0]);
    }
    return true;
  };
  return {
    update(threads: readonly Thread[], excludedThreadIds?: readonly string[]) {
      const excluded = new Set(excludedThreadIds);
      eligible = new Set(threads.filter(thread => !thread.archived && !thread.missing && !thread.separator &&
        !thread.sourceExcluded && !excluded.has(thread.id)).map(thread => thread.id));
      for (const [id, observation] of observations) if (!eligible.has(id)) {
        discardedThrough = Math.max(discardedThrough, observation.checkedAt);
        observations.delete(id);
      }
      for (const [id, observation] of freshFacts) if (!eligible.has(id)) {
        discardedThrough = Math.max(discardedThrough, observation.checkedAt);
        freshFacts.delete(id);
      }
      for (const id of recordedEnds.keys()) if (!eligible.has(id)) recordedEnds.delete(id);
      for (const id of activitySamples.keys()) if (!eligible.has(id)) activitySamples.delete(id);
      for (const id of freshStates.keys()) if (!eligible.has(id)) { freshStates.delete(id); carriedRunning.delete(id); }
    },
    observe(value: TaskStatusResponse) {
      if (!enabled || !taskStatusMap(value)) return;
      if (value.checkedAt < collectionAt) {
        collectionStale = true;
        for (const [id, status] of freshStates) if (status === "running") carriedRunning.add(id);
        return;
      }
      const receivedAt = now();
      serverClock = Math.max(value.checkedAt, serverClock + Math.max(0, receivedAt - clockReceivedAt));
      clockReceivedAt = receivedAt;
      collectionAt = value.checkedAt; collectionStale = false;
      activitySamples.clear();
      const previousFacts = freshFacts, previousCache = new Map(observations), floor = discardedThrough;
      freshStates = new Map();
      freshFacts = new Map();
      carriedRunning.clear();
      for (const row of value.states) {
        if (!eligible.has(row.threadId) || row.checkedAt <= 0 || row.checkedAt > value.checkedAt + 1000 ||
          value.checkedAt - row.checkedAt >= 30000) continue;
        const previous = newer(previousCache.get(row.threadId), previousFacts.get(row.threadId));
        // A generic recorded end does not distinguish success from failure.
        // It cannot erase this exact failed turn until native evidence or a
        // different latest turn supersedes it.
        if (previous?.confirmed === "failed" && row.status === "idle" && row.statusSource !== "desktop" &&
            (!row.latestTurnId || row.latestTurnId === previous.latestTurnId)) {
          freshStates.set(row.threadId, "failed"); freshFacts.set(row.threadId, previous); collectionStale = true; continue;
        }
        if (remember(row.threadId, row.status, row.checkedAt, floor, previous, row.latestTurnId)) {
          freshStates.set(row.threadId, row.status);
          const at = row.recentActivityAt, turnId = row.latestTurnId, end = recordedEnds.get(row.threadId);
          if (row.status === "unknown" && row.statusSource === "rollout" && typeof at === "number" &&
              Number.isSafeInteger(at) && at > 0 && at <= row.checkedAt && at <= value.checkedAt && at <= 8.64e15 &&
              typeof turnId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(turnId) &&
              (!end || turnId !== end.turnId && at > end.at) &&
              (!previous || previous.checkedAt < at && (previous.confirmed === "running" ||
                previous.latestTurnId && previous.latestTurnId !== turnId || previous.confirmed === "idle" && !previous.latestTurnId))) {
            activitySamples.set(row.threadId, { at, turnId, expiresAt: receivedAt + recentActivityWindowMs - (serverClock - at) });
          }
          const confirmed = row.status === "unknown" ? previous : { checkedAt: row.checkedAt, confirmed: row.status,
            ...(row.latestTurnId ? { latestTurnId: row.latestTurnId } : {}) };
          if (confirmed) freshFacts.set(row.threadId, confirmed);
        }
        else {
          // A newer idle/waiting tombstone also defeats the raw old running row.
          if (previous?.confirmed) {
            freshStates.set(row.threadId, previous.confirmed);
            freshFacts.set(row.threadId, previous);
            if (previous.confirmed === "running") carriedRunning.add(row.threadId);
          }
          collectionStale = true;
        }
      }
    },
    observeNativeHistory(threadId: string, history: NativeListHistory | SavedTranscript, requestedAt = now()) {
      const age = now() - requestedAt;
      if (!enabled || !eligible.has(threadId) ||
        !Number.isFinite(history.checkedAt) || history.checkedAt <= 0 ||
        !Number.isFinite(age) || age < 0 || age >= 30000 ||
        history.pocketContent?.scope && history.pocketContent.scope !== scope) return false;
      if (history.source === "rollout") {
        const item = history.recordedTurn;
        if (!item || !["completed", "failed", "interrupted"].includes(item.status) ||
            !Number.isSafeInteger(item.at) || item.at <= 0 || item.at > history.checkedAt ||
            typeof item.turnId !== "string" || !item.turnId.trim()) return false;
        const previous = recordedEnds.get(threadId);
        if (previous && item.at < previous.at) return false;
        // A saved terminal event withdraws only the activity inference. It
        // cannot set the native runtime status or change an authoritative read.
        recordedEnds.set(threadId, { at: item.at, turnId: item.turnId });
        const sample = activitySamples.get(threadId);
        return !!sample && (sample.turnId === item.turnId || sample.at <= item.at) && activitySamples.delete(threadId);
      }
      if (!("runtime" in history) || history.source !== "desktop" || history.resumeState !== "resumed") return false;
      let status: ConfirmedStatus | undefined;
      const turnId = history.activeTurnId;
      const latestTurnId = history.latestTurnId ?? history.turnTiming?.turnId;
      const stopped = !!turnId && history.stopRequest && history.stopRequest.targetTurnId === turnId &&
        ["stopped", "ended"].includes(history.stopRequest.status);
      const terminal = !!turnId && history.turnTiming?.turnId === turnId &&
        ["completed", "failed", "interrupted"].includes(history.turnTiming.status);
      if (history.runtime === "active" && history.pendingRequests?.length) status = history.pendingRequests.some(request => request.kind === "questions")
        ? "waiting_input" : "waiting_approval";
      else if (history.runtime === "active" && !history.canSend && history.hint === "任务正在等待审批或输入，请在 Mac 的 Codex 中处理。") status = "waiting_input";
      else if (history.latestTurnStatus === "failed" && latestTurnId && !(history.runtime === "active" && turnId && turnId !== latestTurnId)) status = "failed";
      else if (stopped || terminal || history.runtime === "idle" && history.latestTurnStatus !== "inProgress") status = "idle";
      else if (conversationIsWorking(history, { observed: true })) status = "running";
      else if (history.runtime === "active" && history.latestTurnStatus === "inProgress" && latestTurnId) status = "running";
      const sample = activitySamples.get(threadId);
      if (!status || sample && history.checkedAt < sample.at || !remember(threadId, status, history.checkedAt, discardedThrough,
        newer(observations.get(threadId), freshFacts.get(threadId)), latestTurnId ?? undefined)) return false;
      activitySamples.delete(threadId);
      freshStates.set(threadId, status);
      carriedRunning.delete(threadId);
      freshFacts.set(threadId, { checkedAt: history.checkedAt, confirmed: status, ...(latestTurnId ? { latestTurnId } : {}) });
      return true;
    },
    project(view: TaskStatusesView) {
      const fresh = !view.runtimeLoading && !view.runtimeUnavailable;
      const states = fresh ? new Map(enabled ? freshStates : view.runtimeStates) : new Map<string, TaskStatus>();
      const listRecordedActivity = new Map<string, ListRecordedActivity>();
      let nextActivityExpiry: number | null = null;
      const clock = now();
      if (fresh) for (const [id, sample] of activitySamples) {
        if (states.get(id) !== "unknown") continue;
        const recent = clock < sample.expiresAt;
        listRecordedActivity.set(id, { at: sample.at, turnId: sample.turnId, recent });
        if (recent) nextActivityExpiry = Math.min(nextActivityExpiry ?? Infinity, sample.expiresAt);
      }
      const listCachedRunningIds = new Set(fresh ? carriedRunning : []);
      let cachedActivity = false;
      if (enabled) for (const [id, observation] of observations) {
        if (!listRecordedActivity.has(id) && observation.confirmed && observation.confirmed !== "idle" && (!states.has(id) || states.get(id) === "unknown")) {
          states.set(id, observation.confirmed); cachedActivity = true;
          if (observation.confirmed === "running") listCachedRunningIds.add(id);
        }
      }
      return { listRuntimeStates: states, listCachedRunningIds, listRecordedActivity, nextActivityExpiry, listRuntimeStale: cachedActivity || view.runtimeUnavailable || fresh && collectionStale,
        listRuntimeCached: cachedActivity || fresh && collectionStale && states.size > 0,
        listRuntimeUnavailable: view.runtimeUnavailable && !cachedActivity,
        listRuntimeLoading: view.runtimeLoading && !cachedActivity };
    },
  };
}
