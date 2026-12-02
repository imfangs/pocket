import React from "react";
import { createRoot } from "react-dom/client";
import PocketToaster from "./PocketToaster";
import AccessGate from "./AccessGate";
import PocketTheme from "./ui/PocketTheme";
import { currentMachineId } from "./machineScope";
import { defaultMachineId } from "./clientConfig";
import { markNotificationSelection, recoverNotificationLaunch, storeNotificationTarget, supersededNotification, type NotificationEntryEvent } from "./notificationTarget";
import "@radix-ui/themes/styles.css";
import "./design-tokens.css";
import "./styles.css";
import "./pwa.css";
import "./polish.css";
import "./motion.css";
import "./english-polish.css";
function renderPocket() {
  createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <PocketTheme>
        <AccessGate />
        <PocketToaster />
      </PocketTheme>
    </React.StrictMode>,
  );
}
// A successful app start ends this outage. The fallback keeps its cooldown
// across failed navigations, and can recover immediately on the next outage.
try { sessionStorage.removeItem("pocket.offline.lastReload"); } catch { /* Storage may be unavailable. */ }
const notificationLaunch = recoverNotificationLaunch();
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", async event => {
    if (notificationLaunch) await notificationLaunch;
    if (!["pocket-open-task", "pocket-open-machine-task"].includes(event.data?.type) || !/^[a-f0-9-]{36}$/i.test(event.data.threadId)) return;
    if (supersededNotification(event.data.clickedAt) || Date.now() >= event.data.expiresAt) {
      event.ports[0]?.postMessage("pocket-task-superseded"); return;
    }
    if ((event.data.machineId ?? defaultMachineId) !== currentMachineId()) return;
    let retained = false;
    try { storeNotificationTarget(sessionStorage, location.search, event.data.threadId); retained = true; } catch {}
    const target: NotificationEntryEvent = new CustomEvent("pocket-open-task", { detail: event.data.threadId, cancelable: true });
    window.dispatchEvent(target);
    if (!target.targetRejected && (retained || target.defaultPrevented)) {
      if (typeof event.data.clickedAt === "number") markNotificationSelection(event.data.clickedAt);
      event.ports[0]?.postMessage("pocket-task-received");
    }
  });
  navigator.serviceWorker
    .register("/sw.js")
    .then(() => navigator.serviceWorker.ready)
    .then(() => {
      document.documentElement.dataset.pwaState = "ready";
      window.dispatchEvent(new Event("navigator-pwa-state"));
    })
    .catch((error) => {
      document.documentElement.dataset.pwaState = "unavailable";
      window.dispatchEvent(new Event("navigator-pwa-state"));
      console.warn("PWA offline shell unavailable:", error.message);
    });
} else document.documentElement.dataset.pwaState = "unavailable";

if (notificationLaunch) void notificationLaunch.finally(renderPocket);
else renderPocket();
