// This entry runs only in the public fallback, never in an open conversation.
const initialDelay = 1_000;
const maxDelay = 30_000;
const reloadCooldown = 60_000;
const reloadKey = "pocket.offline.lastReload";
const maxEntryBytes = 32 * 1024;

async function isPocketEntry(response: Response, expectedUrl: string) {
  if (response.status !== 200 || response.url !== expectedUrl || !response.body ||
      !/^text\/html(?:;|$)/i.test(response.headers.get("Content-Type") || "") ||
      Number(response.headers.get("Content-Length")) > maxEntryBytes) return false;

  // Read a bounded public entry without parsing a document or loading its assets.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, html = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxEntryBytes) {
      void reader.cancel().catch(() => {});
      return false;
    }
    html += decoder.decode(value, { stream: true });
  }
  html += decoder.decode();
  return /<meta\s+name="pocket-build"\s+content="[a-f0-9]{64}"/.test(html) &&
    html.includes('<div id="root">') && !html.includes('name="pocket-offline-shell"');
}

function watchForRecovery() {
  // Both public app entry paths can carry the original machine, chat and fragment.
  if (window.top !== window || !["/", "/index.html"].includes(location.pathname) ||
      !document.querySelector('meta[name="pocket-offline-shell"]')) return;
  const entry = new URL(location.pathname, location.origin).href;
  const mountedAt = performance.now();
  let timer: number | undefined;
  let request: AbortController | undefined;
  let retryDelay = initialDelay, leaving = false, reloading = false;
  const visibleAndOnline = () => !leaving && !reloading && document.visibilityState === "visible" && navigator.onLine;

  function schedule(delay: number) {
    window.clearTimeout(timer);
    if (!visibleAndOnline() || request) return;
    // The GET can succeed just before the navigation fails again. Keep that
    // history entry and its manual retry usable even if this repeats.
    let minimum = 0;
    try {
      const previous = Number(sessionStorage.getItem(reloadKey));
      const elapsed = Date.now() - previous;
      if (previous > 0 && elapsed >= 0) minimum = Math.max(0, reloadCooldown - elapsed);
    } catch { /* A failed write is handled before reloading. */ }
    timer = window.setTimeout(probe, Math.max(delay, minimum));
  }

  async function probe() {
    if (!visibleAndOnline() || request) return;
    const current = new AbortController();
    request = current;
    const timeout = window.setTimeout(() => current.abort(), 5_000);
    try {
      const response = await fetch(entry, { cache: "no-store", credentials: "omit", redirect: "error",
        referrerPolicy: "no-referrer", headers: { Accept: "text/html" }, signal: current.signal });
      if (await isPocketEntry(response, entry) && !current.signal.aborted && visibleAndOnline()) {
        try { sessionStorage.setItem(reloadKey, String(Date.now())); }
        catch {
          // A full or disabled store cannot carry the cooldown across documents.
          if (performance.now() - mountedAt < reloadCooldown) return;
        }
        reloading = true;
        location.reload();
      }
    } catch { /* Stay on the offline page until the public entry can be read. */ }
    finally {
      window.clearTimeout(timeout);
      current.abort();
      if (request === current) {
        request = undefined;
        retryDelay = Math.min(retryDelay * 2, maxDelay);
        schedule(retryDelay);
      }
    }
  }

  function resume() {
    if (!visibleAndOnline()) {
      window.clearTimeout(timer);
      request?.abort();
      request = undefined;
      return;
    }
    retryDelay = initialDelay;
    schedule(initialDelay);
  }
  document.querySelector<HTMLAnchorElement>("a.retry")?.addEventListener("click", event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    reloading = true;
    resume();
    location.reload();
  });
  window.addEventListener("online", resume);
  window.addEventListener("offline", resume);
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("pagehide", () => { leaving = true; resume(); });
  window.addEventListener("pageshow", () => { leaving = false; reloading = false; resume(); });
  resume();
}

watchForRecovery();
