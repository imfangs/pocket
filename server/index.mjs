import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { resolve, join, extname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { NavigatorStore, AppError } from "./store.mjs";
import { readCodexSource } from "./source.mjs";
import { readClaudeSource } from "./claude-source.mjs";
import { ClaudeHistoryPageReader } from "./claude-history.mjs";
import { createClaudeTaskStatusReader } from "./claude-runtime.mjs";
import { ClaudeDesktopService, ClaudeLifecycleService, ClaudeRenameService } from "./claude-desktop.mjs";
import { ClaudeAutomations } from "./claude-automations.mjs";
import { AccessControl, readConnection } from "./auth.mjs";
import { DesktopService } from "./desktop.mjs";
import { OfficialQueue } from "./official-queue.mjs";
import { ReadStateService } from "./read-state.mjs";
import { PocketContentService, POCKET_CONTENT } from "./pocket-content.mjs";
import { HistoryPageReader, currentRecordedHistory, historyMayBeCompressed } from "./history.mjs";
import { withReadRequest } from "./read-request.mjs";
import { createPocketFeedback, isFeedbackMachineRoute } from "./feedback.mjs";
import { ThreadAutomations } from "./thread-automations.mjs";
import { LifecycleService } from "./lifecycle.mjs";
import { RenameService } from "./rename.mjs";
import { TaskStatusService } from "./task-statuses.mjs";
import { Notifications } from "./notifications.mjs";
import { sendCatalog } from "./catalog-response.mjs";
import { MessageImages } from "./message-images.mjs";
import { MessageFiles } from "./message-files.mjs";
import { HTML_PREVIEW_LIMITS } from "./html-preview.mjs";
import { dispatchResponse } from "./dispatch-response.mjs";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isMain } from "../bin/is-main.mjs";
import { openDesktop } from "../bin/desktop-open.mjs";
import { readDeploymentConfig, normalizeDeploymentConfig, readClientProfile } from "./deployment-config.mjs";
import { normalizeClientConfig, serializeClientConfig } from "../shared/client-config.mjs";
import { htmlPreviewShellPath, htmlPreviewShellAlias, interactiveHtmlPolicy } from "../shared/html-runtime-policy.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};
const safeEqual = (a, b) =>
  typeof a === "string" &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
const loopbackSocket = req => {
  const address = req.socket?.remoteAddress;
  if (address === "::1") return true;
  const ipv4 = typeof address === "string" ? address.replace(/^::ffff:/i, "") : "";
  return isIP(ipv4) === 4 && ipv4.startsWith("127.");
};
function receiptReadOptions(url, individual = true) {
  const depths = url.searchParams.getAll("depth");
  if (depths.length && (!individual || depths.length !== 1 || depths[0] !== "deep"))
    throw new AppError("回执核对范围无效", 400);
  return { deep: depths.length === 1 };
}

export function makeApp(options = {}) {
  const deployment = options.deploymentConfig === undefined ? readDeploymentConfig() : normalizeDeploymentConfig(options.deploymentConfig);
  const machineId = options.machineId ?? process.env.NAVIGATOR_MACHINE_ID ?? deployment.machineId ?? "ged";
  if (typeof machineId !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(machineId)) throw new Error("Invalid Pocket machine ID");
  const clientProfile = normalizeClientConfig(options.clientConfig === undefined ? readClientProfile() || { schemaVersion: 1, defaultMachine: machineId,
    machines: [{ id: machineId, label: options.machineLabel === undefined ? "My Mac" : options.machineLabel }], publicOrigin: deployment.publicOrigin } : options.clientConfig);
  const clientScript = serializeClientConfig(clientProfile);
  const store = new NavigatorStore(
    options.dataDir ||
      process.env.NAVIGATOR_DATA_DIR ||
      join(homedir(), "Library/Application Support/CodexNavigator"),
  );
  const provider = options.provider || process.env.NAVIGATOR_PROVIDER || "codex";
  if (!["codex", "claude"].includes(provider)) throw new Error(`Unsupported Pocket provider: ${provider}`);
  const isClaude = provider === "claude";
  const codexHome =
    options.codexHome ||
    process.env.NAVIGATOR_CODEX_HOME ||
    join(homedir(), ".codex");
  const claudeHome =
    options.claudeHome ||
    process.env.NAVIGATOR_CLAUDE_HOME ||
    join(homedir(), ".claude");
  const sourceHome = isClaude ? claudeHome : codexHome;
  const auth = new AccessControl(store.directory, store.db, { minimumPassphraseLength: deployment.minimumPassphraseLength });
  const openThread = options.openThread || (isClaude ? () => { throw new AppError("Claude 会话请在 Claude 桌面端手动打开", 409); } : (id => openDesktop({ threadId:id })));
  const historyPages = options.historyPages || (isClaude ? new ClaudeHistoryPageReader(claudeHome) : new HistoryPageReader(options.historyPageOptions));
  const desktop = isClaude
    ? new ClaudeDesktopService(store, claudeHome, {
        ...(options.claude || {}),
        attachmentOptions: options.attachments,
        onSync: () => { try { sync(); } catch { /* ignore */ } },
      })
    : new DesktopService(
        store,
        codexHome,
        options.desktopRequest,
        options.readHistory,
        { openThread, connectionTimeoutMs: options.connectionTimeoutMs, connectionPollMs: options.connectionPollMs,
          attachmentOptions: options.attachments, readCompressedHistory: (home, id) => historyPages.recent(home, id) },
      );
  const modernControl = desktop.modernControl;
  const officialQueue = new OfficialQueue(store, desktop, codexHome, isClaude ? { enabled: false } : options.officialQueue);
  desktop.officialQueue = officialQueue;
  const unsupportedCoreControl = async () => ({ ok: false, sent: false, status: 'unavailable', code: 'core_operation_unsupported' });
  const readState = new ReadStateService(store, sourceHome, { ...options.readState,
    ...(modernControl || isClaude ? { write: unsupportedCoreControl } : {}),
    ...(isClaude && !options.readState?.readSnapshot ? { readSnapshot: () => null } : {}) });
  const pocketContent = new PocketContentService(store, sourceHome, options.pocketContent);
  const feedback = createPocketFeedback({ store, desktop, machineId, config: options.feedbackConfig,
    ...(options.feedbackOptions || {}) });
  const automations = isClaude
    ? new ClaudeAutomations(options.claude?.desktopRoots || options.claudeSource?.desktopRoots, options.automations)
    : new ThreadAutomations(codexHome, options.automations);
  const catalog = () => automations.enrich(pocketContent.catalog(store.catalog()));
  const notifications = new Notifications(store, desktop, { ...options.notifications, machineId });
  const images = new MessageImages();
  const files = new MessageFiles(options.messageFiles);
  const videoRequests = new Set();
  const previewRequests = new Set();
  let acceptingVideos = true;
  const stopVideoStreams = () => {
    acceptingVideos = false;
    for (const controller of [...videoRequests, ...previewRequests]) controller.abort();
  };
  officialQueue.onQueued = (threadId, requestId, createdAt) => {
    try { notifications.followNativeSubmission(threadId, requestId, createdAt); }
    catch { /* A notification watch cannot change the original enqueue receipt. */ }
  };
  desktop.onAccepted = (id, turnId) => {
    try { notifications.followSubmission(id, turnId); }
    catch { /* Notification bookkeeping must not change an accepted send receipt. */ }
  };
  const readSource = options.readSource || (isClaude
    ? () => readClaudeSource({ claudeHome, ...(options.claudeSource || {}) })
    : () => readCodexSource(codexHome));
  const lifecycle = isClaude
    ? new ClaudeLifecycleService(store, desktop, sync)
    : new LifecycleService(store, desktop, codexHome, sync, { ...options.lifecycle, officialQueue });
  const rename = isClaude
    ? new ClaudeRenameService(store)
    : new RenameService(store, codexHome, sync, {
        ...options.rename, lifecycleBlocked: id => lifecycle.blocked.has(id) || desktop.models.pending(id),
      });
  desktop.renamePending = id => !!rename.active(id);
  lifecycle.renamePending = id => !!rename.active(id);
  lifecycle.modelPending = id => desktop.models.pending(id);
  desktop.onModelChanged = () => { try { sync(); } catch { /* Keep the last source snapshot on a read failure. */ } };
  const taskStatuses = new TaskStatusService({ codexHome: sourceHome, threads: () => store.catalog().threads,
    ...(isClaude ? { read: createClaudeTaskStatusReader({ claudeHome, isDispatching: id => desktop.isDispatching(id), ...(options.claudeRuntime || {}) }), cacheMs: 2500 } : {}),
    ...(modernControl ? { read: modernControl.readStatuses } : {}),
    excluded: () => lifecycle.blocked, ...options.taskStatuses });
  lifecycle.onBlockedChange = () => taskStatuses.invalidate();
  const csrf = randomBytes(24).toString("hex");
  const hosts = new Set(
    options.hosts || deployment.allowedHosts,
  );
  const dist = options.dist || join(root, "dist");
  let sourceReady = false, sourceCheckedAt = null;
  function sync() {
    try {
      const rawSource = isClaude && typeof desktop.mergePendingCreateThreads === "function"
        ? desktop.mergePendingCreateThreads(readSource())
        : readSource();
      const data = pocketContent.source(rawSource);
      store.sync(data);
      sourceReady = true; sourceCheckedAt = Date.now();
      return data.sourceInfo;
    } catch (e) {
      sourceReady = false; sourceCheckedAt = Date.now();
      pocketContent.sourceUnavailable();
      store.failSync(e);
      throw e;
    }
  }
  let readingSync;
  function syncForClient() {
    if (!readingSync) {
      readingSync = (async () => {
        sync();
        const wait = pocketContent.readConfirmationDelay();
        if (wait !== null) { await delay(wait); sync(); }
      })().finally(() => { readingSync = null; });
    }
    return readingSync;
  }
  try {
    sync();
  } catch {
    /* Keep the last successful catalog available. */
  }
  const interval = setInterval(() => {
    try {
      sync();
    } catch {}
  }, 45000);
  interval.unref();
  const json = (res, status, data) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
    });
    res.end(JSON.stringify(data));
  };
  const replyToSend = async (res, threadId, requestId, operation) => {
    const result = await dispatchResponse(operation, () => desktop.getReceipt(threadId, requestId), options.dispatchReplyWaitMs ?? 1000);
    return json(res, result.status, result.data);
  };
  async function body(req, maxBytes = 4 * 1024 * 1024, allowEmpty = false) {
    const isJson = String(req.headers["content-type"] || "").startsWith("application/json");
    if (!isJson && !allowEmpty)
      throw new AppError("需要 JSON 请求", 415);
    const chunks = [];
    let n = 0;
    for await (const chunk of req) {
      n += chunk.length;
      if (n > maxBytes) throw new AppError("请求过大", 413);
      chunks.push(chunk);
    }
    if (allowEmpty && n === 0) return {};
    if (!isJson) throw new AppError("需要 JSON 请求", 415);
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new AppError("JSON 格式不正确");
    }
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader("X-Pocket-Machine", machineId);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; connect-src 'self' https://us.i.posthog.com https://us-assets.i.posthog.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      const host = req.headers.host;
      if (!host || !/^([a-z0-9.-]+|\[[a-f0-9:.]+\])(:\d+)?$/i.test(host))
        throw new AppError("不允许的 Host", 403);
      let url, base;
      try { base = new URL(`http://${host}`); url = new URL(req.url, base); }
      catch { throw new AppError("不允许的 Host", 403); }
      if (url.origin !== base.origin) throw new AppError("不允许的请求地址", 403);
      const storedConnection = options.connection || readConnection(store.directory);
      const connection = deployment.publicOrigin ? {
        publicOrigin: deployment.publicOrigin, temporary: false, configured: true,
        transport: "reverse-proxy", reachability: "not_checked",
      } : storedConnection;
      // A private, validated registration admits exactly its transport origin,
      // never the entire Quick Tunnel hostname suffix or an arbitrary header.
      const publicOrigins = new Set(connection.publicOrigin ? [connection.publicOrigin] : []);
      for (const alias of deployment.additionalPublicOrigins) publicOrigins.add(alias);
      const declaredHosts = new Set([deployment.publicOrigin, ...deployment.additionalPublicOrigins].filter(Boolean).map(value => new URL(value).hostname));
      if (deployment.publicOrigin && storedConnection.connected === true && storedConnection.publicOrigin) {
        const transport = new URL(storedConnection.publicOrigin);
        if (transport.protocol === "https:" && /^[a-z0-9-]+\.trycloudflare\.com$/.test(transport.hostname) &&
            !transport.username && !transport.password && !transport.port && transport.pathname === "/" && !transport.search && !transport.hash)
          publicOrigins.add(transport.origin);
      }
      const publicHosts = new Set([...publicOrigins].map(value => new URL(value).hostname));
      if (!hosts.has(url.hostname) && !publicHosts.has(url.hostname))
        throw new AppError("不允许的 Host", 403);
      const forwarded = req.headers["x-forwarded-proto"];
      if (forwarded && !["http", "https"].includes(forwarded))
        throw new AppError("无效的转发协议", 403);
      const origin = new URL(`${forwarded || "http"}://${host}`).origin;
      const directLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) && loopbackSocket(req) && !forwarded && !req.headers["cf-connecting-ip"];
      if ((declaredHosts.has(base.hostname) || deployment.publicOrigin && publicHosts.has(base.hostname)) &&
          !directLoopback && !publicOrigins.has(origin)) throw new AppError("不允许的入口协议或端口", 403);
      const protectedRequest =
        url.pathname.startsWith("/api/") || url.pathname === "/client-config.js" ||
        !["GET", "HEAD"].includes(req.method);
      if (
        protectedRequest &&
        req.headers.origin &&
        req.headers.origin !== origin
      )
        throw new AppError("拒绝跨站请求", 403);
      if (protectedRequest && req.headers["sec-fetch-site"] === "cross-site")
        throw new AppError("拒绝跨站请求", 403);
      const path = url.pathname,
        method = req.method;
      if (isFeedbackMachineRoute(path, method)) {
        if (!feedback) throw new AppError("反馈服务尚未配置", 503);
        return json(res, 200, await feedback.machineRequest(req, path));
      }
      const authAction =
        path === "/api/auth/login" || path === "/api/auth/logout";
      if (!["GET", "HEAD"].includes(method)) {
        if (
          req.headers.origin !== origin ||
          (!authAction && !safeEqual(req.headers["x-navigator-token"], csrf))
        )
          throw new AppError("请求已过期，请刷新页面", 403);
      }
      if (method === "GET" && path === "/client-config.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(clientScript);
      }
      if (method === "GET" && path === "/api/health")
        return json(res, 200, {
          ok: true,
          app: "codex-navigator",
          machineId,
          ...(isClaude ? { provider: "claude" } : {}),
        });
      const localBearerAllowed =
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
        loopbackSocket(req) &&
        !req.headers["cf-connecting-ip"] &&
        !forwarded;
      if (method === "GET" && path === "/api/auth/status")
        return json(res, 200, {
          authenticated: auth.authenticate(req, localBearerAllowed),
        });
      if (method === "POST" && path === "/api/auth/login") {
        const input = await body(req, 2048);
        const cfIp =
          publicHosts.has(url.hostname) ? req.headers["cf-connecting-ip"] : null;
        const ip =
          typeof cfIp === "string" && isIP(cfIp)
            ? cfIp
            : req.socket.remoteAddress;
        const result = auth.login(input?.passphrase, ip);
        res.setHeader(
          "Set-Cookie",
          auth.cookie(result.token, origin.startsWith("https:")),
        );
        return json(res, 200, {
          authenticated: true,
          expiresAt: result.expiresAt,
        });
      }
      if (method === "POST" && path === "/api/auth/logout") {
        const jsonRequest = String(req.headers["content-type"] || "").startsWith("application/json");
        const endpoints = jsonRequest ? (await body(req, 8192, true))?.notificationEndpoints : undefined;
        if (endpoints !== undefined && (!Array.isArray(endpoints) || endpoints.length > 2 ||
            endpoints.some(endpoint => typeof endpoint !== "string" || !endpoint || endpoint.length > 2048) ||
            new Set(endpoints).size !== endpoints.length))
          throw new AppError("通知订阅无效", 400);
        if (endpoints?.length) {
          if (!safeEqual(req.headers["x-navigator-token"], csrf)) throw new AppError("请求已过期，请刷新页面", 403);
          desktop.transaction(() => {
            if (!auth.authenticate(req)) throw new AppError("请先输入口令", 401);
            for (const endpoint of endpoints) notifications.unsubscribe(endpoint);
            auth.logout(req);
          });
        } else auth.logout(req);
        res.setHeader(
          "Set-Cookie",
          auth.cookie("", origin.startsWith("https:")),
        );
        return json(res, 200, { authenticated: false });
      }
      if (
        path.startsWith("/api/") &&
        !auth.authenticate(req, localBearerAllowed)
      )
        throw new AppError("请先输入口令", 401);
      if (method === "GET" && path === "/api/feedback/config")
        return json(res, 200, feedback?.configuration() || { enabled: false });
      if (method === "GET" && path === "/api/deployment/status") {
        const recorded = auth.config().passwordPolicyMinimum;
        return json(res, 200, { schemaVersion: 1, configured: deployment.configured, machineId,
          publicOriginConfigured: !!deployment.publicOrigin, publicEntryConfigured: !!deployment.publicOrigin || deployment.additionalPublicOrigins.length > 0,
          additionalPublicOriginCount: deployment.additionalPublicOrigins.length, allowedHostCount: hosts.size,
          authentication: { minimumPassphraseLength: auth.minimumPassphraseLength,
            storedPolicyRecorded: recorded !== undefined, storedPolicyMeetsMinimum: recorded === undefined ? null : recorded >= auth.minimumPassphraseLength },
          readiness: { storage: true, source: sourceReady, sourceCheckedAt, desktop: "not_checked", publicEntry: "not_checked" } });
      }
      if (path === "/api/feedback" && method === "POST") {
        if (!feedback) throw new AppError("反馈服务尚未配置", 503);
        return json(res, 200, await feedback.core.submit(await body(req, 6 * 1024 * 1024)));
      }
      const feedbackItem = path.match(/^\/api\/feedback\/([a-f0-9-]{36})(?:\/(retry|image\/(original|annotated)))?$/i);
      if (feedbackItem) {
        if (!feedback) throw new AppError("反馈服务尚未配置", 503);
        if (method === "POST" && feedbackItem[2] === "retry") {
          await body(req, 1024, true);
          return json(res, 200, await feedback.core.retry(feedbackItem[1]));
        }
        if (method === "GET" && feedbackItem[3]) {
          const asset = await feedback.core.readImage(feedbackItem[1], feedbackItem[3]);
          res.writeHead(200, { "Content-Type": asset.mime, "Content-Length": asset.bytes.length,
            "Content-Disposition": `inline; filename="feedback.${asset.mime === "image/png" ? "png" : "jpg"}"`, "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" });
          return res.end(asset.bytes);
        }
        if (method === "GET" && !feedbackItem[2]) return json(res, 200, feedback.core.receipt(feedbackItem[1]));
      }
      if (method === "GET" && path === "/api/connection")
        return json(res, 200, connection);
      if (method === "GET" && path === "/api/catalog")
        return sendCatalog(res, { ...catalog(), csrfToken: csrf }, req.headers["accept-encoding"], { path, method, machineId, headers: req.headers });
      if (method === "GET" && path === "/api/task-statuses")
        return json(res, 200, await taskStatuses.snapshot({ priorityThreadIds: url.searchParams.get("priorityThreadIds") }));
      if (method === "GET" && path === "/api/tasks/create-options")
        return json(res, 200, lifecycle.options());
      if (modernControl && !['GET', 'HEAD'].includes(method) &&
          /^\/api\/tasks\/[^/]+\/(?:model-settings|compact|stop|requests|questions|read-state)(?:\/|$)/.test(path))
        throw Object.assign(new AppError('此原桌面控制能力尚未接入', 503), { code: 'core_operation_unsupported' });
      if (method === "POST" && path === "/api/tasks") {
        const result = lifecycle.startCreate(await body(req, 70000));
        return json(res, result.status === "pending" ? 202 : 200, result);
      }
      if (method === "GET" && path === "/api/task-operations")
        return json(res, 200, lifecycle.list());
      const lifecycleOperation = path.match(/^\/api\/task-operations\/([a-f0-9-]{36})(\/cancel)?$/i);
      if (lifecycleOperation && method === "GET" && !lifecycleOperation[2])
        return json(res, 200, await lifecycle.get(lifecycleOperation[1]));
      if (lifecycleOperation && method === "POST" && lifecycleOperation[2])
        return json(res, 200, await lifecycle.cancel(lifecycleOperation[1]));
      const archiveThread = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/archive$/i);
      if (archiveThread && method === "POST") {
        const result = lifecycle.startArchive(archiveThread[1], await body(req, 2048));
        return json(res, result.status === "pending" ? 202 : 200, result);
      }
      const taskName = path.match(/^\/api\/tasks\/([^/]+)\/name(?:\/([^/]+))?$/);
      if (taskName && method === "GET")
        return json(res, 200, taskName[2]
          ? await rename.get(taskName[1], taskName[2])
          : await rename.inspect(taskName[1]));
      if (taskName && method === "POST" && !taskName[2]) {
        const result = rename.start(taskName[1], await body(req, 8192));
        return json(res, result.status === "pending" ? 202 : 200, result);
      }
      const modelSettings = path.match(/^\/api\/tasks\/([^/]+)\/model-settings(?:\/([^/]+))?$/);
      if (modelSettings && method === "GET")
        return json(res, 200, modelSettings[2]
          ? await desktop.models.get(modelSettings[1], modelSettings[2])
          : await desktop.models.read(modelSettings[1]));
      if (modelSettings && method === "POST" && !modelSettings[2]) {
        const result = desktop.models.start(modelSettings[1], await body(req, 2048));
        return json(res, result.status === "pending" ? 202 : 200, result);
      }
      if (method === "GET" && path === "/api/notifications")
        return json(res, 200, notifications.config());
      if (path === "/api/notifications/subscription" && (method === "POST" || method === "DELETE")) {
        const input = await body(req, 4096);
        // A logout may finish while the phone's request body is arriving.
        if (!auth.authenticate(req, localBearerAllowed)) throw new AppError("请先输入口令", 401);
        return json(res, 200, method === "POST" ? notifications.subscribe(input) : notifications.unsubscribe(input?.endpoint));
      }
      if (path === "/api/notifications/state" && method === "POST")
        return json(res, 200, notifications.subscriptionState((await body(req, 4096)).endpoint));
      if (method === "POST" && path === "/api/sync") {
        await syncForClient();
        return sendCatalog(res, catalog(), req.headers["accept-encoding"], { path, method, machineId, headers: req.headers });
      }
      if (method === "GET" && path === "/api/export") {
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="codex-navigator-${new Date().toISOString().slice(0, 10)}.json"`,
        );
        return json(res, 200, store.export());
      }
      if (method === "POST" && path === "/api/import") {
        store.restore(await body(req));
        return json(res, 200, catalog());
      }
      if (method === "POST" && path === "/api/batch") {
        const b = await body(req);
        return json(res, 200, store.batch(b.ids, b.change));
      }
      const task = path.match(/^\/api\/tasks\/([a-zA-Z0-9-]+)$/);
      const attachment = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/attachments(?:\/([a-f0-9-]{36}))?$/i);
      if (attachment) {
        const [, threadId, uploadId] = attachment;
        if (method === "GET" && !uploadId)
          return json(res, 200, desktop.attachments.list(threadId));
        if (method === "PUT" && uploadId) {
          if ([...url.searchParams.keys()].some(key => !["name", "requestId"].includes(key)) || url.searchParams.getAll("name").length !== 1 || url.searchParams.getAll("requestId").length > 1) throw new AppError("附件参数无效");
          if (Number(req.headers["content-length"]) > desktop.attachments.maxBytes) throw new AppError("每个附件最多 20 MiB", 413);
          req.setTimeout(120000, () => req.destroy());
          const pendingRequest = url.searchParams.get("requestId");
          return json(res, 200, await (pendingRequest === null
            ? desktop.attachments.upload(threadId, uploadId, url.searchParams.get("name"), req.headers["content-type"], req)
            : desktop.attachments.uploadReserved(threadId, pendingRequest, uploadId, url.searchParams.get("name"), req.headers["content-type"], req)));
        }
        if (method === "DELETE" && uploadId)
          return json(res, 200, desktop.attachments.remove(threadId, uploadId));
        if (method === "GET" && uploadId) {
          if (url.searchParams.has("original")) {
            if (url.searchParams.getAll("original").length !== 1 || url.searchParams.get("original") !== "1" ||
                [...url.searchParams.keys()].some(key => key !== "original")) throw new AppError("附件原图参数无效", 400);
            const data = await desktop.attachments.readOriginal(threadId, uploadId);
            const encodedName = encodeURIComponent(data.name).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
            res.writeHead(200, {
              "Content-Type": data.mime, "Content-Length": data.bytes.length,
              "Content-Disposition": `attachment; filename*=UTF-8''${encodedName}`,
              "X-Pocket-File-Sha256": data.sha256, "X-Pocket-Original-Available": data.originalAvailable ? "1" : "0",
              "Cross-Origin-Resource-Policy": "same-origin", "Content-Security-Policy": "default-src 'none'; sandbox",
            });
            return res.end(data.bytes);
          }
          if (url.searchParams.get("metadata") === "1")
            return json(res, 200, desktop.attachments.metadata(threadId, uploadId));
          const data = await desktop.attachments.read(threadId, uploadId, url.searchParams.get("preview") === "1");
          res.writeHead(200, {
            "Content-Type": data.mime, "Content-Length": data.bytes.length,
            "Content-Disposition": `${data.kind === "image" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(data.name)}`,
            "Cross-Origin-Resource-Policy": "same-origin", "Content-Security-Policy": "default-src 'none'; sandbox",
          });
          return res.end(data.bytes);
        }
      }
      const taskPin = path.match(/^\/api\/tasks\/([a-zA-Z0-9-]+)\/pin$/);
      if (taskPin && method === "POST")
        return json(res, 200, store.setPin(taskPin[1], await body(req, 2048)));
      const taskPriority = path.match(/^\/api\/tasks\/([a-zA-Z0-9-]+)\/priority$/);
      if (taskPriority && method === "POST")
        return json(res, 200, store.setPriority(taskPriority[1], await body(req, 2048)));
      const taskHidden = path.match(/^\/api\/tasks\/([a-zA-Z0-9-]+)\/hidden$/);
      if (taskHidden && method === "POST") {
        const input = await body(req, 2048);
        if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.hidden !== "boolean" ||
            Object.keys(input).some(key => key !== "hidden" && key !== "scope") ||
            Object.hasOwn(input, "scope") && (typeof input.scope !== "string" || !input.scope || input.scope.length > 512))
          throw new AppError("隐藏请求只接受 hidden 布尔值与可选的来源 scope");
        if (input.scope !== undefined && input.scope !== pocketContent.scope) throw new AppError("会话来源已变化，请重新选择。", 409);
        return json(res, 200, { ...store.setHidden(taskHidden[1], { hidden: input.hidden }), visibilityScope: pocketContent.scope });
      }
      const taskConnection = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/connection$/i);
      if (taskConnection && method === "GET")
        return json(res, 200, desktop.connection(taskConnection[1]));
      const taskSend = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/send$/i);
      if (taskSend && method === "GET") {
        const turn = await withReadRequest(req, res, signal => desktop.checkActiveTurn(taskSend[1], signal));
        if (turn !== undefined) json(res, 200, { threadId: taskSend[1], activeTurnId: turn });
        return;
      }
      if (taskSend && method === "POST")
        return json(res, 200, await officialQueue.send(taskSend[1], await body(req, 70000)));
      const withdrawal = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/codex-queue\/([a-f0-9-]{36})\/(withdraw|withdrawals\/([a-f0-9-]{36}))$/i);
      if (withdrawal) {
        const [, thread, original, action, opId] = withdrawal;
        const manager = officialQueue.withdrawals;
        if (!manager) throw new AppError('此 Mac 无法管理原生队列',404);
        if (method === 'GET' && opId) return json(res,200,await manager.read(thread,original,opId));
        if (method === 'POST' && action === 'withdraw') {
          const input = await body(req,2048);
          const result = await dispatchResponse(manager.start(thread,original,input),()=>manager.peek(thread,original,input.operationId),options.dispatchReplyWaitMs ?? 1000);
          return json(res,result.status,result.data);
        }
      }
      const codexQueue = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/codex-queue(?:\/([a-f0-9-]{36}))?$/i);
      if (codexQueue && method === "GET") {
        const options = receiptReadOptions(url, !!codexQueue[2]);
        return json(res, 200, codexQueue[2]
          ? await officialQueue.check(codexQueue[1], codexQueue[2], options)
          : await officialQueue.list(codexQueue[1]));
      }
      if (codexQueue && !codexQueue[2] && method === "POST")
        return json(res, 200, await officialQueue.add(codexQueue[1], await body(req, 70000)));
      const threadAutomations = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/automations$/i);
      if (threadAutomations && method === "GET") {
        store.thread(threadAutomations[1]);
        return json(res, 200, automations.details(threadAutomations[1]));
      }
      const history = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/history$/i);
      if (history && method === "GET") {
        const start = performance.now();
        const data = await desktop.history(history[1]);
        notifications.watch(history[1], data);
        res.setHeader("Server-Timing", `desktop_history;dur=${(performance.now() - start).toFixed(1)}`);
        const thread = store.thread(history[1]);
        const result = officialQueue.advertised(thread.id) ? { ...data, codexQueueSupported: true } : data;
        return sendCatalog(res, files.attach(thread, images.attach(thread, result)), req.headers["accept-encoding"], { path, method, machineId, headers: req.headers });
      }
      const historyPage = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/transcript-page$/i);
      if (historyPage && method === "GET") {
        const start = performance.now(), id = historyPage[1];
        const thread = store.thread(id);
        if ([...url.searchParams.keys()].some(key => !["before", "limit"].includes(key)) ||
            url.searchParams.getAll("before").length > 1 || url.searchParams.getAll("limit").length > 1)
          throw new AppError("历史分页参数无效", 400);
        const rawLimit = url.searchParams.get("limit");
        if (rawLimit !== null && !/^(?:[1-9]|[1-7]\d|80)$/.test(rawLimit)) throw new AppError("历史分页条数无效", 400);
        const data = await withReadRequest(req, res, signal => historyPages.read(codexHome, id, {
          before: url.searchParams.get("before"), limit: rawLimit === null ? 80 : Number(rawLimit), signal,
        }));
        if (!data) return;
        res.setHeader("Server-Timing", `history_page;dur=${(performance.now() - start).toFixed(1)}`);
        // Historical pages are display-only. Do not mint read observations or
        // pass these messages into the live history/receipt controllers.
        const enriched = desktop.attachments.enrich(id, { ...data, source: data.source || "rollout" });
        return sendCatalog(res, files.attach(thread, images.attach(thread, enriched)), req.headers["accept-encoding"]);
      }
      const transcript = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/transcript$/i);
      if (transcript && method === "GET") {
        const start = performance.now();
        const thread = store.thread(transcript[1]);
        const observed = await withReadRequest(req, res, async signal => {
          try {
            return readState.observeTranscript(transcript[1], () => pocketContent.transcript(transcript[1], desktop.transcript(transcript[1])));
          }
          catch (error) {
            if (!historyMayBeCompressed(error)) throw error;
            const recent = await historyPages.recent(codexHome, transcript[1], { signal });
            const saved = desktop.attachments.enrich(transcript[1], { source: "rollout", messages: recent.messages,
              hasMore: !!recent.hasMore, turnTiming: recent.turnTiming || null, checkedAt: Date.now(),
              ...(recent.recordedTurn && { recordedTurn: recent.recordedTurn }),
              [POCKET_CONTENT]: recent[POCKET_CONTENT] });
            // This source was read asynchronously. A later native before/after
            // pair cannot authorize marking a newer desktop snapshot as read.
            return { ...pocketContent.transcript(transcript[1], saved), readObservation: null };
          }
        });
        if (!observed) return;
        const current = isClaude ? observed : currentRecordedHistory(codexHome, transcript[1], observed);
        const data = files.attach(thread, images.attach(thread, current));
        res.setHeader("Server-Timing", `transcript;dur=${(performance.now() - start).toFixed(1)}`);
        return sendCatalog(res, data, req.headers["accept-encoding"], { path, method, machineId, headers: req.headers });
      }
      const markRead = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/read$/i);
      if (markRead && method === "POST") {
        const result = await readState.markRead(markRead[1], await body(req, 2048));
        if (result.status === "read") {
          sync();
          return json(res, 200, { ...result, thread: store.thread(markRead[1]) });
        }
        return json(res, 200, result);
      }
      const image = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/images\/([a-f0-9]{64})$/i);
      if (image && method === "GET") {
        const data = await images.read(store.thread(image[1]), image[2]);
        res.writeHead(200, {
          "Content-Type": data.type,
          "Content-Length": data.bytes.length,
          "Content-Disposition": "inline",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        });
        return res.end(data.bytes);
      }
      const fileImage = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/files\/([a-f0-9]{64})\/image$/i);
      if (fileImage) {
        if (method !== "GET") throw new AppError("图片预览只支持读取", 405);
        if (url.search) throw new AppError("图片预览参数无效", 400);
        const data = await files.readImage(store.thread(fileImage[1]), fileImage[2]);
        res.writeHead(200, {
          "Content-Type": data.type,
          "Content-Length": data.bytes.length,
          "Content-Disposition": "inline",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        });
        return res.end(data.bytes);
      }
      const htmlPreview = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/files\/([a-f0-9]{64})\/preview$/i);
      if (htmlPreview && method === "GET") {
        if (!acceptingVideos) throw new AppError("文件服务正在重启，请稍后重试", 503);
        if (url.search) throw new AppError("文件预览参数无效", 400);
        if (previewRequests.size >= HTML_PREVIEW_LIMITS.concurrent) throw new AppError("同时预览的文件过多，请稍后重试。", 503);
        const controller = new AbortController();
        previewRequests.add(controller);
        const cancel = () => controller.abort();
        const destroy = () => res.destroy();
        controller.signal.addEventListener("abort", destroy, { once: true });
        const timeout = setTimeout(cancel, 30000); timeout.unref();
        req.once("aborted", cancel); res.once("close", cancel);
        let complete;
        const finished = new Promise(resolve => { complete = resolve; });
        res.once("finish", complete); res.once("close", complete);
        try {
          const data = await files.readHtmlPreview(store.thread(htmlPreview[1]), htmlPreview[2], { signal: controller.signal });
          if (controller.signal.aborted || res.destroyed) { res.destroy(); return; }
          res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
          res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
          json(res, 200, data);
          // Reserve the bounded bundle slot until the response drains, not
          // just until filesystem assembly completes for a slow connection.
          await finished;
          return;
        } catch (failure) {
          if (controller.signal.aborted || res.destroyed) { res.destroy(); return; }
          throw failure;
        } finally {
          previewRequests.delete(controller);
          clearTimeout(timeout);
          controller.signal.removeEventListener("abort", destroy);
          req.removeListener("aborted", cancel); res.removeListener("close", cancel);
          res.removeListener("finish", complete); res.removeListener("close", complete);
        }
      }
      const fileAudio = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/files\/([a-f0-9]{64})\/audio$/i);
      if (fileAudio) {
        if (!["GET", "HEAD"].includes(method)) throw new AppError("音频预览只支持读取", 405);
        if (url.search) throw new AppError("音频预览参数无效", 400);
        if (!acceptingVideos) throw new AppError("媒体服务正在重启，请稍后重试", 503);
        const controller = new AbortController();
        videoRequests.add(controller);
        const cancel = () => controller.abort();
        req.once("aborted", cancel); res.once("close", cancel);
        let audio;
        try {
          audio = await files.openAudio(store.thread(fileAudio[1]), fileAudio[2], {
            method, range: req.headers.range, ifRange: req.headers["if-range"], signal: controller.signal,
          });
          if (controller.signal.aborted || res.destroyed) { res.destroy(); return; }
          res.writeHead(audio.status, audio.headers);
          if (audio.stream) await pipeline(audio.stream, res, { signal: controller.signal });
          else res.end();
        } catch (error) {
          if (res.headersSent || controller.signal.aborted || res.destroyed) { res.destroy(); return; }
          throw error;
        } finally {
          videoRequests.delete(controller);
          req.removeListener("aborted", cancel); res.removeListener("close", cancel);
          await audio?.close();
        }
        return;
      }
      const messageFile = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/files\/([a-f0-9]{64})$/i);
      if (messageFile && ["GET", "HEAD"].includes(method) && url.searchParams.has("video")) {
        if (!acceptingVideos) throw new AppError("视频服务正在重启，请稍后重试", 503);
        if (url.searchParams.getAll("video").length !== 1 || url.searchParams.get("video") !== "1" ||
            [...url.searchParams.keys()].some(key => !["video", "download"].includes(key)) ||
            url.searchParams.has("download") && (url.searchParams.getAll("download").length !== 1 || url.searchParams.get("download") !== "1"))
          throw new AppError("视频参数无效", 400);
        const controller = new AbortController();
        videoRequests.add(controller);
        const cancel = () => controller.abort();
        req.once("aborted", cancel); res.once("close", cancel);
        let video;
        try {
          video = await files.openVideo(store.thread(messageFile[1]), messageFile[2], {
            method, range: req.headers.range, ifRange: req.headers["if-range"], signal: controller.signal,
          });
          if (controller.signal.aborted || res.destroyed) { res.destroy(); return; }
          const headers = { ...video.headers, "Cross-Origin-Resource-Policy": "same-origin",
            "Content-Security-Policy": "default-src 'none'; sandbox" };
          if (url.searchParams.get("download") === "1" && headers["Content-Disposition"])
            headers["Content-Disposition"] = headers["Content-Disposition"].replace(/^inline\b/, "attachment");
          res.writeHead(video.status, headers);
          if (video.stream) await pipeline(video.stream, res, { signal: controller.signal });
          else res.end();
        } catch (error) {
          if (res.headersSent || controller.signal.aborted || res.destroyed) { res.destroy(); return; }
          throw error;
        } finally {
          videoRequests.delete(controller);
          req.removeListener("aborted", cancel); res.removeListener("close", cancel);
          await video?.close();
        }
        return;
      }
      if (messageFile && method === "GET") {
        const data = await files.read(store.thread(messageFile[1]), messageFile[2]);
        res.writeHead(200, {
          "Content-Type": data.type,
          "Content-Length": data.bytes.length,
          "Content-Disposition": data.disposition,
          "Cross-Origin-Resource-Policy": "same-origin",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        });
        return res.end(data.bytes);
      }
      const message = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/messages$/i);
      if (message && method === "POST") {
        const input = await body(req, 70000);
        if (isClaude && input && typeof input === "object" && !Array.isArray(input)) {
          const requestId = (typeof input.requestId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.requestId)
            ? input.requestId : randomUUID()).toLowerCase();
          return await replyToSend(res, message[1], requestId, desktop.send(message[1], { ...input, requestId }));
        }
        return await replyToSend(res, message[1], input?.requestId, desktop.send(message[1], input));
      }
      const receipt = path.match(
        /^\/api\/tasks\/([a-f0-9-]{36})\/messages\/([a-f0-9-]{36})$/i,
      );
      if (receipt && method === "GET")
        return json(res, 200, await desktop.checkReceipt(receipt[1], receipt[2], receiptReadOptions(url)));
      const outbox = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/outbox\/([a-f0-9-]{36})(\/(?:send|edit|resume))?$/i);
      const compact = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/compact$/i);
      const stop = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/stop$/i);
      if (stop && method === "POST")
        return json(res, 200, await desktop.stop(stop[1], await body(req)));
      const stopReceipt = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/stop\/([a-f0-9-]{36})$/i);
      if (stopReceipt && method === "GET")
        return json(res, 200, desktop.stops.receipt(stopReceipt[1], stopReceipt[2]));
      const resumeQueue = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/queue\/resume$/i);
      if (resumeQueue && method === "POST")
        return json(res, 200, await desktop.resumeQueue(resumeQueue[1], await body(req)));
      const response = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/requests\/([a-f0-9]{64})\/respond$/i);
      const answer = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/questions\/([a-f0-9]{64})\/answer$/i);
      if (answer && method === "POST")
        return json(res, 200, await desktop.answer(answer[1], answer[2], await body(req, 70000)));
      if (response && method === "POST")
        return json(res, 200, await desktop.respond(response[1], response[2], await body(req)));
      const responseReceipt = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/responses\/([a-f0-9-]{36})$/i);
      if (responseReceipt && method === "GET")
        return json(res, 200, desktop.getResponseReceipt(responseReceipt[1], responseReceipt[2]));
      if (compact && method === "POST")
        return json(res, 200, await desktop.compact(compact[1], await body(req)));
      const compactReceipt = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/compact\/([a-f0-9-]{36})$/i);
      if (compactReceipt && method === "GET")
        return json(res, 200, desktop.getCompactionReceipt(compactReceipt[1], compactReceipt[2]));
      if (outbox) {
        if (method === "PATCH" && !outbox[3])
          return json(res, 200, desktop.editQueued(outbox[1], outbox[2], await body(req, 70000)));
        if (method === "DELETE" && !outbox[3])
          return json(res, 200, desktop.cancelQueued(outbox[1], outbox[2], await body(req)));
        if (method === "POST" && outbox[3] === "/send")
        return await replyToSend(res, outbox[1], outbox[2], desktop.dispatchQueued(outbox[1], outbox[2], await body(req)));
        if (method === "POST" && ["/edit", "/resume"].includes(outbox[3]))
          return json(res, 200, desktop.pauseQueued(outbox[1], outbox[2], await body(req), outbox[3] === "/resume"));
      }
      if (task && method === "PATCH")
        return json(res, 200, store.patchThread(task[1], await body(req)));
      const open = path.match(/^\/api\/open\/([a-f0-9-]{36})$/i);
      if (open && method === "POST") {
        const input = await body(req, 1024, true);
        if (!input || typeof input !== "object" || Array.isArray(input) ||
            Object.keys(input).some(key => key !== "intent") ||
            input.intent !== undefined && !["reading", "open-only"].includes(input.intent))
          throw new AppError("连接参数无效", 400);
        const t = store.thread(open[1]);
        if (input.intent === "reading") {
          const connection = desktop.connect(t.id, { reading: true });
          // Staying on a reading view is not another explicit navigation/open.
          return json(res, 200, { status: connection ? "handoff_requested" : "skipped", thread: { ...t, ...store.annotation(t.id, t) },
            connection: connection || desktop.connection(t.id) });
        }
        desktop.requireLifecycleOpen(t.id);
        if (t.missing)
          throw new AppError("来源中已找不到这条会话，请先同步", 409);
        if (input.intent === "open-only") {
          if (t.sourceExcluded || t.separator || desktop.renamePending?.(t.id))
            throw new AppError("当前无法打开这条会话", 409);
          try { await openThread(t.id); }
          catch (err) {
            if (isClaude && err instanceof AppError) throw err;
            throw new AppError("Mac 未确认打开这条会话", 503);
          }
          const thread = store.recordOpen(t.id);
          return json(res, 200, { status: "open_requested", thread, connection: { status: "idle" },
            ...(thread.archived ? { readOnly:true } : {}) });
        }
        if (t.archived) {
          await openThread(t.id);
          return json(res, 200, { status: "handoff_requested", thread: store.recordOpen(t.id),
            connection: { status: "idle" }, readOnly: true });
        }
        const connection = desktop.connect(t.id);
        const updated = store.recordOpen(t.id);
        return json(res, 200, { status: "handoff_requested", thread: updated, connection });
      }
      if (method === "POST" && path === "/api/groups")
        return json(res, 201, store.saveGroup(await body(req)));
      const group = path.match(/^\/api\/groups\/([a-f0-9-]{36})$/i);
      if (group && method === "PATCH")
        return json(res, 200, store.saveGroup(await body(req), group[1]));
      if (group && method === "DELETE") {
        store.deleteGroup(group[1]);
        return json(res, 200, { ok: true });
      }
      if (path.startsWith("/api/")) throw new AppError("接口不存在", 404);
      if (method !== "GET" && method !== "HEAD")
        throw new AppError("不支持的方法", 405);
      const isHtmlPreviewShell = [htmlPreviewShellPath, htmlPreviewShellAlias].includes(path);
      if (isHtmlPreviewShell && url.search) throw new AppError("页面预览参数无效", 400);
      let file = isHtmlPreviewShell ? join(dist, htmlPreviewShellPath.slice(1)) : resolve(dist, "." + decodeURIComponent(path));
      if (!file.startsWith(dist + "/") && file !== dist)
        throw new AppError("无效路径", 403);
      if (!isHtmlPreviewShell && (path === "/" || !extname(path))) file = join(dist, "index.html");
      if (!existsSync(file))
        throw new AppError("页面不存在，请先构建项目", 404);
      const content = readFileSync(file);
      if (isHtmlPreviewShell) {
        res.setHeader("Content-Security-Policy", interactiveHtmlPolicy);
        res.removeHeader("X-Frame-Options");
      }
      if (path === "/sw.js") res.setHeader("Service-Worker-Allowed", "/");
      res.writeHead(200, {
        "Content-Type": mime[extname(file)] || "application/octet-stream",
      });
      res.end(method === "HEAD" ? undefined : content);
    } catch (e) {
      if (e.status === 429) res.setHeader("Retry-After", "900");
      json(res, e.status || 500, {
        error: e.status ? e.message : "操作未完成，请刷新后重试",
        ...(e.status ? {} : { detail: String(e.message).slice(0, 250) }),
      });
    }
  });
  const close = () => {
    clearInterval(interval);
    taskStatuses.stop();
    modernControl?.close();
    desktop.close?.();
    officialQueue.close();
    lifecycle.stop();
    rename.stop();
    desktop.models.stop();
    notifications.stop();
    desktop.stopQueue();
    historyPages.close?.();
    feedback?.stop();
    store.close();
  };
  server.on("listening", () => { desktop.startQueue(); notifications.start(); lifecycle.start(); feedback?.start(); });
  server.on("close", close);
  return { server, store, sync, auth, lifecycle, rename, feedback, stopVideoStreams };
}
if (isMain(import.meta.url)) {
  const { server, stopVideoStreams } = makeApp();
  const port = Number(process.env.PORT || 4397);
  server.listen(port, "127.0.0.1", () =>
    console.log(`Pocket ready on loopback port ${port}`),
  );
  for (const signal of ["SIGTERM", "SIGINT"])
    process.on(signal, () => { stopVideoStreams(); server.close(() => process.exit(0)); });
}
