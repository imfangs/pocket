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
const validTask = value => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const launchLifetime = 30_000;
const offerLifetime = 3000;
function freshClick(clickedAt) {
  const age = Date.now() - clickedAt;
  return Number.isFinite(clickedAt) && age >= 0 && age <= launchLifetime;
}
let latestClick;
function pocketWindow(client) {
  if (!client || client.frameType === "nested") return null;
  try {
    const url = new URL(client.url);
    return url.origin === self.location.origin && ["/", "/index.html"].includes(url.pathname) ? url : null;
  } catch { return null; }
}
function windowMachine(url) {
  const machines = url.searchParams.getAll("machine");
  return machines.length === 0 ? defaultMachine : machines.length === 1 && validMachine(machines[0]) ? machines[0] : null;
}
// One short-lived routing record outside the public shell cache. Each edit is
// a single transaction, including compare-and-delete on consumption/sign-out.
function editLaunch(edit) {
  if (!globalThis.indexedDB) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let db, tx, finished = false, result = null;
    const finish = error => {
      if (finished) return;
      finished = true; clearTimeout(timer); db?.close();
      if (error) reject(error); else resolve(result);
    };
    // A blocked/private store must never prevent opening the real deep link.
    const timer = setTimeout(() => { try { tx?.abort(); } catch {} finish(new Error("Notification launch storage timed out")); }, 650);
    const open = indexedDB.open("pocket-notification-launch-v1", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("launch");
    open.onerror = () => finish(open.error);
    open.onsuccess = () => {
      db = open.result;
      if (finished) { db.close(); return; }
      tx = db.transaction("launch", "readwrite");
      const store = tx.objectStore("launch"), read = store.get("latest");
      read.onsuccess = () => {
        const previous = read.result, fresh = freshClick(previous?.clickedAt);
        const next = edit(fresh ? previous : null);
        result = next.result ?? null;
        if (next.write) store.put(next.write, "latest");
        else if (previous && (!fresh || next.remove)) store.delete("latest");
      };
      tx.oncomplete = () => finish();
      tx.onabort = tx.onerror = () => finish(tx.error || new Error("Notification launch was interrupted"));
    };
  });
}
const appWindows = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });
self.addEventListener("message", event => {
  const client = event.source, url = pocketWindow(client), port = event.ports[0];
  if (!url || client.type !== "window" || !client.id) return;
  if (event.data?.type === "pocket-clear-notification-launch" && validMachine(event.data.machineId)) {
    const clearedAt = Math.min(Date.now(), event.data.clearedAt ?? Date.now());
    const predatesLogout = click => click?.machineId === event.data.machineId && click.clickedAt <= clearedAt;
    if (predatesLogout(latestClick)) latestClick.claimed = true;
    event.waitUntil(editLaunch(old => ({ remove: predatesLogout(old) })).catch(() => {}));
    return;
  }
  if (event.data?.type !== "pocket-notification-start" || !port) return;
  event.waitUntil((async () => {
    let target = null;
    try {
      const windows = (await appWindows()).filter(other => pocketWindow(other));
      target = await editLaunch(old => {
        if (!old || !validMachine(old.machineId) || !validTask(old.threadId)) return {};
        if (latestClick && (latestClick.claimed || latestClick.clickedAt !== old.clickedAt ||
            latestClick.machineId !== old.machineId || latestClick.threadId !== old.threadId)) return {remove:true};
        const bareStart = url.pathname === "/" && !url.search && !url.hash;
        if (old.recipient) {
          // A newly waking, already enumerated client can start before its
          // message listener exists. Only this exact window can claim.
          if (client.id !== old.recipient) return {};
        } else {
          // Only a unique new window can take the openWindow fallback.
          const fresh = windows.filter(other => !old.existing.includes(other.id));
          if (fresh.length !== 1 || fresh[0].id !== client.id) return {};
        }
        return {remove:true, result:{machineId:old.machineId, threadId:old.threadId, clickedAt:old.clickedAt, apply:bareStart}};
      });
    } catch { /* The actual URL and normal login still work without IndexedDB. */ }
    if (target && latestClick?.machineId === target.machineId && latestClick.threadId === target.threadId &&
        latestClick.clickedAt === target.clickedAt) latestClick.claimed = true;
    port.postMessage(target?.apply ? {machineId:target.machineId, threadId:target.threadId, clickedAt:target.clickedAt} : null);
  })());
});

function offerTask(client, machineId, threadId, clickedAt) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = accepted => { clearTimeout(timer); channel.port1.close(); resolve(accepted); };
    const timer = setTimeout(() => finish(false), offerLifetime);
    channel.port1.onmessage = message => {
      if (message.data === "pocket-task-received" || message.data === "pocket-task-superseded") finish(message.data);
    };
    // Older clients only understand the unscoped message for the default Mac.
    try { client.postMessage({type:machineId === defaultMachine ? "pocket-open-task" : "pocket-open-machine-task", threadId, machineId, clickedAt, expiresAt:Date.now() + offerLifetime}, [channel.port2]); }
    catch { finish(false); }
  });
}
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const threadId = event.notification.data?.threadId;
  const machineId = event.notification.data?.machineId ?? defaultMachine;
  if (!validTask(threadId) || !validMachine(machineId)) return;
  const clickedAt = Date.now();
  const click = latestClick = {clickedAt, machineId, threadId, claimed:false};
  const current = () => click === latestClick && !click.claimed && freshClick(clickedAt);
  const target = machineId === defaultMachine ? `/?task=${encodeURIComponent(threadId)}`
    : `/?machine=${encodeURIComponent(machineId)}&task=${encodeURIComponent(threadId)}`;
  event.waitUntil((async () => {
    const windows = await appWindows();
    const existing = windows.find(client => {
      const url = pocketWindow(client);
      return url && windowMachine(url) === machineId;
    });
    const existingIds = windows.filter(pocketWindow).map(client => client.id);
    const remember = recipient => editLaunch(() => {
      if (!current()) return {};
      if (existingIds.length > 64) return {remove:true};
      return {write:{machineId, threadId, clickedAt, recipient, existing:existingIds}};
    }).catch(() => {});
    if (existing && current()) {
      let focusTimer;
      try {
        const saved = remember(existing.id);
        const focused = Promise.race([existing.focus().then(() => true, () => false),
          new Promise(resolve => { focusTimer = setTimeout(() => resolve(false), 1500); })]);
        // A waking WebKit client may not finish focus before its page starts.
        const [didFocus, receipt] = await Promise.all([focused, offerTask(existing, machineId, threadId, clickedAt), saved]);
        if (receipt === "pocket-task-superseded" || didFocus && receipt) {
          await editLaunch(old => ({remove:click === latestClick && old?.clickedAt === clickedAt && old?.recipient === existing.id})).catch(() => {});
          return;
        }
      } catch { /* A closed client cannot own this click. Never navigate a silent draft window. */ }
      finally { clearTimeout(focusTimer); }
    }
    if (!current()) return;
    // An installed host can open the manifest start_url even when asked to
    // open a deep link. Record the click before requesting its new window.
    await remember(null);
    if (!current()) return;
    let opened;
    try { opened = await self.clients.openWindow(target); }
    catch { /* No confirmed launch. Discard the unclaimed fallback below. */ }
    if (!globalThis.indexedDB) return;
    if (opened === null) {
      // Installed hosts can return null even after starting a same-origin
      // window. Give it a brief chance to appear, then bind its actual ID.
      for (let attempt = 0; !opened && current() && attempt < 8; attempt++) {
        const fresh = (await appWindows()).filter(client => pocketWindow(client) && !existingIds.includes(client.id));
        if (fresh.length > 1) break;
        if (fresh.length === 1) opened = fresh[0];
        else await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    const openedUrl = pocketWindow(opened);
    await editLaunch(old => {
      if (!old || !current() || old.clickedAt !== clickedAt || old.machineId !== machineId || old.threadId !== threadId) return {};
      // A returned direct link already owns its route. An unrelated or absent
      // window must never leave a ticket for a later Home Screen icon launch.
      if (!openedUrl || !opened.id || existingIds.includes(opened.id) ||
          openedUrl.pathname !== "/" || openedUrl.search || openedUrl.hash) return {remove:true};
      return {write:{...old, recipient:opened.id}};
    }).catch(() => {});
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
