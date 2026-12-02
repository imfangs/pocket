import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, BellOff } from "lucide-react";
import { t, useLocale } from "./i18n";
import { currentMachineId } from "./machineScope";
import { changeNotificationBinding, notificationLogoutFailedEvent, notificationReadFailure, readNotificationBinding, type NotificationBinding } from "./notificationBinding";
import { readableRequestError } from "./requestError";
import { AppIcon } from "./ui/AppIcon";
import { Button } from "./ui/Button";

export default function NotificationSettings() {
  useLocale();
  const machine = currentMachineId();
  const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone;
  const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const needsHomeScreen = appleMobile && !standalone;
  const supported = !needsHomeScreen && "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
  const [binding, setBinding] = useState<NotificationBinding | null>(null);
  const [busy, setBusy] = useState<"read" | "change" | null>("read");
  const [message, setMessage] = useState("");
  const active = useRef<{ controller: AbortController; changing: boolean } | null>(null);

  const check = useCallback(async () => {
    if (!machine || !supported || active.current?.changing) return;
    active.current?.controller.abort();
    const controller = new AbortController();
    active.current = { controller, changing: false };
    setBusy("read");
    try {
      const result = await readNotificationBinding(machine, controller.signal);
      if (controller.signal.aborted) return;
      setBinding(result.binding);
      setMessage(result.message);
    } catch {
      if (controller.signal.aborted) return;
      setBinding(null);
      setMessage(notificationReadFailure(machine));
    } finally {
      if (!controller.signal.aborted) { active.current = null; setBusy(null); }
    }
  }, [machine, supported]);

  useEffect(() => {
    if (!supported) return;
    void check();
    const visible = () => { if (document.visibilityState === "visible") void check(); };
    const logoutFailed = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== machine) return;
      active.current?.controller.abort();
      active.current = null;
      setBinding(null);
      void check();
    };
    window.addEventListener(notificationLogoutFailedEvent, logoutFailed);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", check);
    return () => {
      active.current?.controller.abort();
      active.current = null;
      window.removeEventListener(notificationLogoutFailedEvent, logoutFailed);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", check);
    };
  }, [check, supported, machine]);

  const toggle = async () => {
    if (!machine || !binding || active.current) return;
    const controller = new AbortController();
    active.current = { controller, changing: true };
    setBusy("change");
    setMessage("");
    try {
      const result = await changeNotificationBinding(machine, binding, controller.signal);
      if (controller.signal.aborted) return;
      setBinding(result.binding);
      setMessage(result.message);
    } catch (error) {
      if (!controller.signal.aborted) setMessage(readableRequestError(error));
    } finally {
      if (!controller.signal.aborted) { active.current = null; setBusy(null); }
    }
  };

  const button = busy === "change" ? "处理中…" : busy === "read" ? "正在核对…" :
    binding === null ? "核对通知状态" : binding.enabled ? "关闭通知" : "开启通知";
  const help = supported ? "在 Pocket 打开或发送过的任务：完成、失败或需要处理时通知。" :
    needsHomeScreen ? "从手机主屏幕打开 Pocket 后可开启。" : "此浏览器暂不支持任务通知。";
  return <section className="notification-setting" aria-label={t("任务通知")}>
    <div className="notification-setting-row"><strong>{t("任务通知")}</strong>
      {supported && <Button className="secondary" variant="soft" color="gray" disabled={busy !== null} onClick={() => void (binding ? toggle() : check())}>
        <AppIcon icon={binding?.enabled ? BellOff : Bell} kind="auxiliary" />{t(button)}
      </Button>}
    </div>
    <p className="field-help">{t(help)}</p>
    {message && <p className="inline-error" role="alert">{t(message)}</p>}
  </section>;
}
