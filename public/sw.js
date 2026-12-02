try { if (typeof importScripts === "function") importScripts("/client-config.js"); } catch { /* Public offline fallback remains available. */ }
const defaultMachine = globalThis.POCKET_CLIENT_CONFIG?.defaultMachine || "local";
const registeredMachines = globalThis.POCKET_CLIENT_CONFIG?.machines || [{id:defaultMachine}];
const validMachine = value => typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(value) && registeredMachines.some(machine=>machine.id===value);
const loadedClientConfig = globalThis.POCKET_CLIENT_CONFIG;
const clientConfigReady = loadedClientConfig?.schemaVersion === 1 && Array.isArray(loadedClientConfig.machines) &&
  loadedClientConfig.machines.length > 0 && loadedClientConfig.machines.length <= 32 &&
  loadedClientConfig.machines.every(machine=>typeof machine?.id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(machine.id)) &&
  new Set(loadedClientConfig.machines.map(machine=>machine.id)).size === loadedClientConfig.machines.length &&
  loadedClientConfig.machines.some(machine=>machine.id===loadedClientConfig.defaultMachine);
const CACHE = "navigator-public-shell-v14";
const RECOVERY_SCRIPT = "/src/offlineRecovery.ts";
const PUBLIC_FILES = [
  "/startup.css",
  "/theme.js",
  "/language.js",
  "/client-config.js",
  "/offline.html",
  RECOVERY_SCRIPT,
  "/manifest.webmanifest",
  "/icons/pocket-v1.svg",
  "/icons/pocket-v1-16.png",
  "/icons/pocket-v1-32.png",
  "/icons/pocket-v1-180.png",
  "/icons/pocket-v1-192.png",
  "/icons/pocket-v1-512.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable.png",
  "/icons/apple-touch-icon.png",
];
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(async (cache) => {
        if (!clientConfigReady) throw new Error("Client configuration is not ready; keep the existing worker");
        await cache.addAll(PUBLIC_FILES);
        const offline = await cache.match("/offline.html");
        const html = offline ? await offline.text() : "";
        // During a CDN rollout the script and offline page may arrive at
        // different times. Keep the active shell until this pair agrees.
        if (!html.includes(`name="pocket-offline-shell" content="${CACHE}"`) ||
            !html.includes(`src="${RECOVERY_SCRIPT}"`))
          throw new Error("Offline shell version is not ready");
        const recovery = await cache.match(RECOVERY_SCRIPT);
        if (!/^(?:text|application)\/javascript(?:;|$)/i.test(recovery?.headers.get("Content-Type") || ""))
          throw new Error("Offline recovery script is not ready");
      })
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener("push", event => {
  let data;
  try { data = event.data.json(); } catch { return; }
  if (!/^[a-f0-9-]{36}$/i.test(data?.threadId) || typeof data.body !== "string") return;
  const machineId = data.machineId ?? defaultMachine;
  if (!validMachine(machineId)) return;
  const title = typeof data.title === "string" ? data.title.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim() : "";
  const name = title || "Pocket";
  const status = data.body === "任务已完成" ? "已完成" : data.body === "任务执行失败" ? "失败" : data.body === "任务需要你处理" ? "待处理" : null;
  const heading = status ? `【${status}】${name}` : name;
  event.waitUntil(self.registration.showNotification(Array.from(heading).slice(0, 120).join(""), {
    body: status ? "" : data.body.slice(0, 100), icon: "/icons/pocket-v1-192.png", badge: "/icons/pocket-v1-192.png",
    tag: `pocket-${machineId}-${data.eventId}`, data: { threadId: data.threadId, machineId },
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const id = event.notification.data?.threadId;
  if (!/^[a-f0-9-]{36}$/i.test(id)) return;
  const machineId = event.notification.data?.machineId ?? defaultMachine;
  if (!validMachine(machineId)) return;
  const target = machineId === defaultMachine ? `/?task=${encodeURIComponent(id)}`
    : `/?machine=${encodeURIComponent(machineId)}&task=${encodeURIComponent(id)}`;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find(client => {
      let url;
      try { url = new URL(client.url); } catch { return false; }
      return client.frameType !== "nested" && url.origin === self.location.origin &&
        ["/", "/index.html"].includes(url.pathname) && (url.searchParams.get("machine") ?? defaultMachine) === machineId;
    });
    if (existing) {
      let acknowledged = false;
      try {
        await existing.focus();
        acknowledged = await new Promise(resolve => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => { channel.port1.close(); resolve(false); }, 3000);
        channel.port1.onmessage = message => {
          if (message.data !== "pocket-task-received") return;
          clearTimeout(timer); channel.port1.close(); resolve(true);
        };
        // Older clients do not understand machine IDs. Never send them a
        // remote task through the legacy unscoped message type.
          try { existing.postMessage({ type: machineId === defaultMachine ? "pocket-open-task" : "pocket-open-machine-task", threadId: id, machineId }, [channel.port2]); }
          catch { clearTimeout(timer); channel.port1.close(); resolve(false); }
        });
      } catch { /* A closed/unfocusable client cannot own this click; use a new target window. */ }
      // A silent/old client can still own drafts. Keep it intact on fallback.
      if (!acknowledged) await self.clients.openWindow(target);
    } else await self.clients.openWindow(target);
  })());
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (k) => k.startsWith("navigator-public-shell-") && k !== CACHE,
            )
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    url.origin !== self.location.origin ||
    event.request.method !== "GET" ||
    url.pathname.startsWith("/api/")
  )
    return;
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request, { cache: "no-store" })
        .then((response) =>
          response.status >= 500 ? caches.match("/offline.html") : response,
        )
        .catch(() => caches.match("/offline.html")),
    );
    return;
  }
  if (PUBLIC_FILES.includes(url.pathname) && !url.search)
    event.respondWith(
      caches
        .match(event.request)
        .then((cached) => cached || fetch(event.request)),
    );
});
