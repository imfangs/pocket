import { api } from "./api.ts";
import { currentMachineId } from "./machineScope.ts";
import { readingCacheFence } from "./readingCacheStorage.ts";
import { readableRequestError } from "./requestError.ts";
import { holdReload } from "./updateSafety.ts";

export type NotificationBinding = { publicKey: string; endpoint: string | null; enabled: boolean };
type Change = { endpoint: string; enabled: boolean; acknowledged?: boolean; rejection?: string };
type Result = { binding: NotificationBinding | null; message: string };
type Session = { lifetime: AbortController; change?: Promise<Result>; unconfirmed?: Change; enrollments: Set<string> };
const sessions = new Map<string, Session>();
export const notificationLogoutFailedEvent = "pocket-notification-logout-failed";

const unknownMessage = "通知设置的更改结果待确认，请核对通知状态。";
export const unknownLogoutMessage = "暂时无法确认是否已退出，请在联网后核对。";
const changedEndpointMessage = "此设备的推送订阅已更换，已核对当前订阅的设置。";

function bindingSession(machine: string) {
  let session = sessions.get(machine);
  if (!session) {
    session = { lifetime: new AbortController(), enrollments: new Set() };
    sessions.set(machine, session);
  }
  return session;
}

export function clearNotificationSession(machine: string) {
  sessions.get(machine)?.lifetime.abort();
  sessions.delete(machine);
}

function checkOwner(machine: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (currentMachineId() !== machine) throw Error("电脑响应来源不匹配，请重新连接。");
}

function browserStep<T>(promise: Promise<T>, signal?: AbortSignal, timeout: number | null = 10000, message = "通知服务未就绪，请重开页面") {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: () => void;
  const deadline = new Promise<never>((_, reject) => {
    cancel = () => reject(signal?.reason);
    if (timeout !== null) timer = setTimeout(() => reject(Error(message)), timeout);
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
  });
  return Promise.race([promise, deadline]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  });
}

async function browserSubscription(signal?: AbortSignal) {
  return browserStep((async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return await registration?.pushManager?.getSubscription() ?? null;
  })(), signal);
}

async function endpointEnabled(machine: string, endpoint: string, signal?: AbortSignal) {
  checkOwner(machine, signal);
  const result = await api<{ enabled: boolean }>("/api/notifications/state", "POST", { endpoint }, { signal });
  if (typeof result?.enabled !== "boolean") throw Error("暂时无法读取通知设置");
  return result.enabled;
}

async function observeBinding(machine: string, session: Session, publicKey: string, signal: AbortSignal): Promise<Result> {
  checkOwner(machine, signal);
  const change = session.unconfirmed;
  // First account for the original write. The browser might since have replaced its endpoint.
  const original = change ? await endpointEnabled(machine, change.endpoint, signal) : null;
  const endpoint = (await browserSubscription(signal))?.endpoint ?? null;
  const enabled = endpoint === null ? false : change?.endpoint === endpoint && original !== null ? original : await endpointEnabled(machine, endpoint, signal);
  checkOwner(machine, signal);
  if (change?.enabled === false && original === false) session.enrollments.delete(change.endpoint);
  if (enabled && endpoint) session.enrollments.add(endpoint);
  let message = "";
  if (change) {
    if (session.unconfirmed === change) delete session.unconfirmed;
    if (endpoint !== change.endpoint) message = changedEndpointMessage;
    else if (original !== change.enabled && change.acknowledged === undefined)
      message = change.rejection ?? (change.enabled ? "通知仍未开启，请重试。" : "通知仍然开启，请重试。");
  }
  return { binding: { publicKey, endpoint, enabled }, message };
}

export async function readNotificationBinding(machine: string, viewSignal: AbortSignal): Promise<Result> {
  const session = bindingSession(machine);
  const signal = AbortSignal.any([viewSignal, session.lifetime.signal]);
  // A reopened Settings waits for the previous dialog's registration before reading this Mac.
  if (session.change) await browserStep(session.change.catch(() => {}), signal, null);
  checkOwner(machine, signal);
  const config = await api<{ publicKey: string }>("/api/notifications", "GET", undefined, { signal });
  if (!config?.publicKey) throw Error("暂时无法读取通知设置");
  return observeBinding(machine, session, config.publicKey, signal);
}

async function applyChange(machine: string, session: Session, binding: NotificationBinding, viewSignal: AbortSignal): Promise<Result> {
  const signal = AbortSignal.any([viewSignal, session.lifetime.signal]);
  // A suspended tab can finish a permission dialog before receiving the other tab's logout event.
  const fence = readingCacheFence(machine);
  const checkGesture = () => {
    checkOwner(machine, signal);
    if (readingCacheFence(machine) !== fence) throw Error("登录已过期，请重新输入口令。");
  };
  const enabled = !binding.enabled;
  const release = holdReload("通知设置尚未完成，请稍后更新。");
  let changedBeforeTap = false;
  let submittedEndpoint: string | undefined;
  try {
    checkGesture();
    // iOS requires requestPermission to start directly in the user's click handler.
    if (enabled && await browserStep(Notification.requestPermission(), signal, null) !== "granted")
      throw Error("通知未获允许，可在系统设置中开启");
    checkGesture();
    let subscription = await browserSubscription(signal);
    checkGesture();
    changedBeforeTap = (subscription?.endpoint ?? null) !== binding.endpoint;
    if (!changedBeforeTap) {
      if (enabled) {
        const bytes = Uint8Array.from(atob(binding.publicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
        const existingKey = subscription?.options.applicationServerKey;
        if (existingKey && (existingKey.byteLength !== bytes.length || new Uint8Array(existingKey).some((value, index) => value !== bytes[index])))
          throw Error("这台电脑的通知配置尚未同步，请稍后重试。");
        if (!subscription) {
          const registration = await browserStep(navigator.serviceWorker.ready, signal);
          checkGesture();
          subscription = await browserStep(registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes }),
            signal, 30000, "尚未取得此设备的推送订阅，请重试。");
        }
      }
      checkGesture();
      if (!subscription) throw Error("暂时无法读取通知设置");
      const change: Change = { endpoint: subscription.endpoint, enabled };
      const payload = enabled ? subscription.toJSON() : { endpoint: subscription.endpoint };
      submittedEndpoint = change.endpoint;
      session.unconfirmed = change;
      if (enabled) session.enrollments.add(change.endpoint);
      try {
        // Once dispatched, let the receipt settle even if the initiating dialog closes.
        const receipt = await api<{ enabled: boolean }>("/api/notifications/subscription", enabled ? "POST" : "DELETE", payload, { signal: session.lifetime.signal });
        if (receipt?.enabled === enabled) change.acknowledged = enabled;
      } catch (error) {
        if (error instanceof Error && "status" in error) change.rejection = readableRequestError(error);
      }
    }
  } finally { release(); }
  try {
    let result = await observeBinding(machine, session, binding.publicKey, session.lifetime.signal);
    if (changedBeforeTap) result.message = changedEndpointMessage;
    // Retire only this phone's known old registrations, after its replacement
    // was explicitly enabled and observed on the same Mac. Passive reads never write.
    if (enabled && result.binding?.enabled && submittedEndpoint === result.binding.endpoint && session.enrollments.size > 1) {
      for (const endpoint of session.enrollments) {
        if (endpoint === submittedEndpoint) continue;
        if ((await browserSubscription(signal))?.endpoint !== submittedEndpoint) break;
        checkGesture();
        try {
          const receipt = await api<{ enabled: boolean }>("/api/notifications/subscription", "DELETE", { endpoint }, { signal });
          if (receipt?.enabled === false) session.enrollments.delete(endpoint);
        } catch { /* Keep the exact endpoint available for sign-out or another explicit replacement. */ }
      }
      result = await observeBinding(machine, session, binding.publicKey, session.lifetime.signal);
    }
    return result;
  } catch {
    return { binding: null, message: notificationReadFailure(machine) };
  }
}

export function changeNotificationBinding(machine: string, binding: NotificationBinding, signal: AbortSignal) {
  const session = bindingSession(machine);
  if (session.change) return session.change;
  session.change = applyChange(machine, session, binding, signal).finally(() => { delete session.change; });
  return session.change;
}

export function notificationReadFailure(machine: string) {
  return sessions.get(machine)?.unconfirmed ? unknownMessage : "暂时无法读取通知设置";
}

// End any outstanding permission/subscribe gesture immediately. A request already sent
// can still commit on the Mac, including after its browser response is lost.
export async function logoutWithNotifications(machine: string) {
  const session = bindingSession(machine);
  session.lifetime.abort();
  const fence = readingCacheFence(machine);
  const ownsLogout = () => sessions.get(machine) === session && currentMachineId() === machine && readingCacheFence(machine) === fence;
  const checkLogoutOwner = () => {
    if (!ownsLogout()) throw new DOMException("Session changed", "AbortError");
  };
  try {
    const current = "serviceWorker" in navigator && "PushManager" in window ? await browserSubscription() : null;
    const endpoints = new Set(session.enrollments);
    // The last submitted and the current endpoint are the two that may still
    // race sign-out. Earlier known registrations receive their own confirmed removal.
    for (const endpoint of [session.unconfirmed?.endpoint, current?.endpoint]) {
      if (endpoint) { endpoints.delete(endpoint); endpoints.add(endpoint); }
    }
    // Older Mac versions clean up with DELETE. The logout body also lets an updated
    // Mac revoke both endpoints together with the original cookie session.
    for (const endpoint of endpoints) {
      checkLogoutOwner();
      const receipt = await api<{ enabled: boolean }>("/api/notifications/subscription", "DELETE", { endpoint });
      if (receipt?.enabled !== false) throw Error("退出未完成，请检查连接后重试。");
    }
    checkLogoutOwner();
    const notificationEndpoints = [...endpoints].slice(-2);
    let receipt: { authenticated: unknown } | null;
    try {
      receipt = await api("/api/auth/logout", "POST", notificationEndpoints.length ? { notificationEndpoints } : {});
    } catch (error) {
      if (error instanceof Error && "status" in error && Number(error.status) < 500) throw error;
      receipt = null; // An interrupted response may follow a committed logout.
    }
    checkLogoutOwner();
    if (typeof receipt?.authenticated !== "boolean") {
      receipt = await api<{ authenticated: unknown }>("/api/auth/status", "GET", undefined, { timeoutMs: 4000 }).catch(() => null);
      checkLogoutOwner();
    }
    if (receipt?.authenticated !== false)
      throw Error(receipt?.authenticated === true ? "退出未完成，请检查连接后重试。" : unknownLogoutMessage);
    return true;
  } catch (error) {
    if (!ownsLogout()) return false;
    sessions.set(machine, { lifetime: new AbortController(), enrollments: session.enrollments });
    // Cleanup may have succeeded even though sign-out failed. Re-read any open settings.
    window.dispatchEvent(new CustomEvent(notificationLogoutFailedEvent, { detail: machine }));
    throw error;
  }
}
