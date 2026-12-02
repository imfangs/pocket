import { machineStorageKey, isMachineId, type MachineId } from "./machineScope.ts";

const taskPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const validTask = (value: unknown): value is string => typeof value === "string" && taskPattern.test(value);
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;
export type NotificationEntryEvent = CustomEvent<string> & { targetRejected?: boolean };
function routeTask(search: string) {
  const values = new URLSearchParams(search).getAll("task");
  return values.length === 1 && validTask(values[0]) ? values[0] : null;
}
const keys = (machine?: MachineId | null) => ({ task: machineStorageKey("pocket.pending-task", machine), entry: machineStorageKey("pocket.pending-task-entry", machine) });

export function notificationRouteUrl(href: string, machine: MachineId, target: string | null) {
  if (!isMachineId(machine) || target !== null && !validTask(target)) throw new Error("会话链接无效。");
  const url = new URL(href);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("会话链接无效。");
  url.search = ""; url.hash = "";
  url.searchParams.set("machine", machine);
  if (target) url.searchParams.set("task", target);
  return url.href;
}

/** Keep only the target and the existing task route, never arbitrary URL parameters. */
export function storeNotificationTarget(storage: Storage, search: string, target: string, machine?: MachineId | null) {
  if (!validTask(target)) throw new Error("会话链接无效。");
  const key = keys(machine);
  storage.setItem(key.task, target);
  storage.setItem(key.entry, JSON.stringify({ version: 1, target, routeTask: routeTask(search) }));
}
export function clearNotificationTarget(storage: Storage, machine?: MachineId | null) {
  const key = keys(machine); storage.removeItem(key.task); storage.removeItem(key.entry);
}
export function readInitialNotificationTarget(storage: Storage, search: string, machine?: MachineId | null) {
  const explicit = routeTask(search), key = keys(machine);
  let pending: string | null = null, matchesReceipt = false;
  try {
    const value = storage.getItem(key.task); pending = validTask(value) ? value : null;
    const marker = storage.getItem(key.entry);
    if (marker && marker.length <= 160) {
      const entry = JSON.parse(marker);
      matchesReceipt = !!pending && entry && typeof entry === "object" && !Array.isArray(entry) &&
        Object.keys(entry).length === 3 && entry.version === 1 && entry.target === pending &&
        (entry.routeTask === null || validTask(entry.routeTask)) && entry.routeTask === explicit;
    }
  } catch { /* The explicit URL remains usable without storage. */ }
  return matchesReceipt ? pending : explicit ?? pending;
}

let latestSelection = -Infinity;
export function markNotificationSelection(at = Date.now()) { latestSelection = Math.max(latestSelection, at); }
export function supersededNotification(clickedAt: unknown) {
  return clickedAt !== undefined && (typeof clickedAt !== "number" || !Number.isFinite(clickedAt) || clickedAt < latestSelection ||
    Date.now() < clickedAt || Date.now() - clickedAt > 30_000);
}

// A new Home Screen window may have an active registration before gaining
// a controller. Only Pocket's own root registration can recover its click.
async function notificationWorker(): Promise<ServiceWorker | undefined> {
  const workers = navigator.serviceWorker;
  if (!workers) return;
  if (workers.controller) return workers.controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const registration = await Promise.race([
      workers.getRegistration("/"),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 500); }),
    ]);
    const worker = registration?.active;
    if (registration?.scope === new URL("/", location.origin).href &&
        worker?.scriptURL === new URL("/sw.js", location.origin).href) return worker;
  } catch { /* Direct chat links and ordinary startup still work. */ }
  finally { clearTimeout(timer); }
}

export function clearSignedOutNotification(machineId: MachineId) {
  const clearedAt = Date.now();
  markNotificationSelection(clearedAt);
  try { clearNotificationTarget(sessionStorage, machineId); } catch {}
  void notificationWorker().then(worker => worker?.postMessage({
    type: "pocket-clear-notification-launch", machineId, clearedAt,
  })).catch(() => {});
}

function waitForLaunchFocus(): Promise<boolean> {
  if (document.visibilityState === "visible") return Promise.resolve(true);
  return new Promise(resolve => {
    const finish = (visible: boolean) => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      resolve(visible);
    };
    const onVisible = () => { if (document.visibilityState === "visible") finish(true); };
    const timer = setTimeout(() => finish(false), 30_000);
    document.addEventListener("visibilitychange", onVisible);
  });
}

// Only a fresh, bare Home Screen launch can take an overriding route; explicit
// URLs still tell the worker which window opened without delaying app startup.
export function recoverNotificationLaunch(): Promise<void> | undefined {
  if (!navigator.serviceWorker || window.top !== window || !["/", "/index.html"].includes(location.pathname)) return;
  const standalone = matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone;
  const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (!standalone || navigation && navigation.type !== "navigate") return;

  const original = location.href;
  const bare = location.pathname === "/" && !location.search && !location.hash;
  const handoff = notificationWorker().then(async worker => {
    if (!worker || bare && !await waitForLaunchFocus() || location.href !== original) return;
    await new Promise<void>(resolve => {
      const channel = new MessageChannel();
      const finish = () => { clearTimeout(timer); channel.port1.close(); resolve(); };
      // Older installed workers can ignore this request.
      const timer = setTimeout(finish, 1500);
      channel.port1.onmessage = event => {
        const target = event.data;
        if (bare && location.href === original && document.visibilityState === "visible" &&
            isMachineId(target?.machineId) && validTask(target.threadId) &&
            typeof target.clickedAt === "number" && !supersededNotification(target.clickedAt)) {
          try {
            history.replaceState(history.state, "", notificationRouteUrl(original, target.machineId, target.threadId));
            markNotificationSelection(target.clickedAt);
            try { clearNotificationTarget(sessionStorage, target.machineId); } catch {}
          } catch {}
        }
        finish();
      };
      try { worker.postMessage({ type: "pocket-notification-start" }, [channel.port2]); }
      catch { finish(); }
    });
  });
  if (bare) return handoff;
}
