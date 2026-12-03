import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { initialTaskStatuses, startTaskStatusPolling, type TaskStatusResponse } from "./taskStatuses";
import { createTaskHotset, taskStatusRequestPath, type TaskHotsetContext } from "./taskHotset";
import { createListActivityCache, type NativeListObservation } from "./listActivityCache";
import { createReadHealth } from "./readHealth";
import { useReadHealth } from "./useReadHealth";

export default function useTaskStatuses(context: TaskHotsetContext & { machine: string | null; readingScope?: string }) {
  const { machine, readingScope } = context;
  const owner = useMemo(() => ({ hotset: createTaskHotset(), listCache: createListActivityCache(machine, readingScope), readHealth: createReadHealth() }), [machine, readingScope]);
  const runtimeReadHealth = useReadHealth(owner.readHealth);
  const latestOwner = useRef(owner); latestOwner.current = owner;
  const [observed, setObserved] = useState(() => ({ owner, view: initialTaskStatuses() }));
  // A scope switch must also be safe during render, before passive cleanup.
  const view = observed.owner === owner ? observed.view : initialTaskStatuses();
  const { hotset, listCache } = owner;
  const pollingRef = useRef<ReturnType<typeof startTaskStatusPolling> | null>(null);
  const refresh = useCallback(() => pollingRef.current?.refresh() ?? Promise.resolve(), []);
  const { threads, activity, selectedId, excludedThreadIds, draftIds } = context;
  listCache.update(threads, excludedThreadIds);
  useLayoutEffect(() => { hotset.update({ threads, activity, selectedId, excludedThreadIds, draftIds,
    runtimeStates: view.runtimeLoading || view.runtimeUnavailable ? null : view.runtimeStates }); },
    [hotset, threads, activity, selectedId, excludedThreadIds, draftIds, view.runtimeStates, view.runtimeLoading, view.runtimeUnavailable]);
  useEffect(() => {
    let active = true;
    const polling = startTaskStatusPolling({
      request: signal => api<TaskStatusResponse>(taskStatusRequestPath(hotset.priorityThreadIds()), "GET", undefined, { signal }),
      onObservation: response => { if (active && latestOwner.current === owner) { hotset.observe(response); listCache.observe(response); } },
      onChange: view => { if (active && latestOwner.current === owner) setObserved({ owner, view }); },
      onReadHealth: event => { if (active && latestOwner.current === owner) owner.readHealth.observe(event); },
    });
    pollingRef.current = polling;
    return () => { active = false; if (pollingRef.current === polling) pollingRef.current = null; polling.stop(); };
  }, [owner, hotset, listCache]);
  const observeNativeHistory = useCallback<NativeListObservation>((id, history, requestedAt) => {
    if (latestOwner.current === owner && listCache.observeNativeHistory(id, history, requestedAt))
      setObserved(previous => previous.owner === owner ? { ...previous } : { owner, view: initialTaskStatuses() });
  }, [owner, listCache]);
  const projection = listCache.project(view);
  const expiry = projection.nextActivityExpiry;
  useEffect(() => {
    if (expiry === null) return;
    const timer = window.setTimeout(() => setObserved(previous => previous.owner === owner ? { ...previous } : previous),
      Math.max(0, Math.ceil(expiry - performance.now())));
    return () => window.clearTimeout(timer);
  }, [owner, expiry]);
  return { ...view, ...projection, runtimeReadHealth, runtimeCompletion: owner.readHealth.getCompletionSnapshot(), refresh, observeNativeHistory };
}
