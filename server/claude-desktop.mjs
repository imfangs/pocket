import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { AppError } from "./store.mjs";
import { Attachments } from "./attachments.mjs";
import {
  defaultDesktopRoots,
  discoverClaudeBinary,
  isProcessAlive,
  readLiveClaudeSessions,
  UUID_RE,
} from "./claude-runtime.mjs";
import { readClaudeTranscript } from "./claude-history.mjs";

const textHash = text => createHash("sha256").update(String(text)).digest("hex");

function defaultClaudeRunner({
  claudeBin,
  cwd,
  args,
  env,
  onSpawn,
  timeoutMs = 300000,
}) {
  return new Promise(resolve => {
    let settled = false;
    let stdoutBuf = "";
    let stderrTail = "";
    let sessionId = null;
    let turnId = null;
    let resultText = null;
    let isError = false;
    let timedOut = false;

    const proc = spawn(claudeBin, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    onSpawn?.(proc);

    const finish = payload => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill("SIGINT"); } catch { /* ignore */ }
      setTimeout(() => { try { proc.kill("SIGTERM"); } catch { /* ignore */ } }, 1500).unref?.();
    }, timeoutMs);
    timer.unref?.();

    proc.stdout.on("data", chunk => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const ev = JSON.parse(trimmed);
          if (typeof ev.session_id === "string" && UUID_RE.test(ev.session_id)) sessionId = ev.session_id;
          if (ev.type === "assistant" && typeof ev.uuid === "string") turnId = ev.uuid;
          if (ev.type === "result") {
            if (typeof ev.result === "string") resultText = ev.result;
            if (ev.is_error === true) isError = true;
            if (typeof ev.uuid === "string" && !turnId) turnId = ev.uuid;
          }
        } catch { /* ignore malformed stream line */ }
      }
    });

    proc.stderr.on("data", chunk => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
    });

    proc.on("error", err => {
      finish({ ok: false, code: "claude_spawn_failed", error: err.message, sessionId, turnId });
    });

    proc.on("close", (code, signal) => {
      if (stdoutBuf.trim().startsWith("{")) {
        try {
          const ev = JSON.parse(stdoutBuf.trim());
          if (typeof ev.session_id === "string" && UUID_RE.test(ev.session_id)) sessionId = ev.session_id;
          if (ev.type === "result") {
            if (typeof ev.result === "string") resultText = ev.result;
            if (ev.is_error === true) isError = true;
          }
        } catch { /* ignore */ }
      }
      if (signal === "SIGINT" || signal === "SIGTERM") {
        finish({ ok: false, code: timedOut ? "claude_timeout" : "interrupted", sessionId, turnId, resultText });
        return;
      }
      if (code === 0 && !isError) {
        finish({ ok: true, sessionId, turnId: turnId || randomUUID(), resultText });
      } else {
        finish({
          ok: false,
          code: "claude_turn_failed",
          error: resultText || stderrTail.trim() || `Claude exited with code ${code}`,
          sessionId,
          turnId,
        });
      }
    });
  });
}

export class ClaudeDesktopService {
  constructor(store, claudeHome, options = {}) {
    this.store = store;
    this.claudeHome = claudeHome;
    this.desktopRoots = options.desktopRoots || defaultDesktopRoots();
    this.checkPid = options.checkPid || isProcessAlive;
    this.claudeBin = options.claudeBin || discoverClaudeBinary({ desktopRoots: this.desktopRoots });
    this.baseUrl = options.baseUrl ?? process.env.NAVIGATOR_CLAUDE_BASE_URL ?? "";
    this.apiKey = options.apiKey ?? process.env.NAVIGATOR_CLAUDE_API_KEY ?? "";
    this.defaultModel = options.defaultModel ?? process.env.NAVIGATOR_CLAUDE_MODEL ?? "";
    this.permissionMode = options.permissionMode ?? process.env.NAVIGATOR_CLAUDE_PERMISSION_MODE ?? "";
    this.mcpConfig = options.mcpConfig ?? process.env.NAVIGATOR_CLAUDE_MCP_CONFIG ?? "";
    this.runner = options.runner || defaultClaudeRunner;
    this.onSync = options.onSync || (() => {});
    this.onAccepted = null;
    this.onModelChanged = null;
    this.renamePending = () => false;
    this.sending = new Set();
    this.inFlight = new Map();
    this.stopReceipts = new Map();
    this.store.db.exec(`CREATE TABLE IF NOT EXISTS dispatches(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,text_hash TEXT NOT NULL,status TEXT NOT NULL,turn_id TEXT,code TEXT,created_at INTEGER NOT NULL,auto_direct INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS outgoing_messages(id TEXT PRIMARY KEY REFERENCES dispatches(id),thread_id TEXT NOT NULL,text TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS claude_dispatches(
      id TEXT PRIMARY KEY COLLATE NOCASE,
      thread_id TEXT NOT NULL,
      text TEXT NOT NULL,
      text_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      turn_id TEXT,
      code TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS claude_dispatches_thread ON claude_dispatches(thread_id, created_at DESC);`);
    this.attachments = new Attachments(store, options.attachmentOptions);
    this.modernControl = null;
    this.officialQueue = null;
    this.models = {
      pending: () => false,
      read: async id => {
        const thread = this.store.thread(id);
        return {
          threadId: id,
          editable: false,
          supported: false,
          savedModelSettings: thread.savedModelSettings || null,
          reason: "Claude 会话模型设置请在 Claude 桌面端调整",
        };
      },
      get: async () => { throw new AppError("Claude 会话暂不支持远程修改模型", 404); },
      start: () => { throw new AppError("Claude 会话暂不支持远程修改模型", 409); },
      stop: () => {},
    };
    this.stops = {
      receipt: (threadId, requestId) => {
        const key = `${threadId}:${requestId}`;
        const row = this.stopReceipts.get(key);
        if (!row) throw new AppError("找不到这条停止记录", 404);
        return row;
      },
    };
  }

  transaction(fn) {
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.store.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
  }

  isDispatching(threadId) {
    return this.inFlight.has(threadId);
  }

  connection(threadId) {
    const live = readLiveClaudeSessions(this.claudeHome, { checkPid: this.checkPid }).get(threadId);
    const now = Date.now();
    return {
      status: "connected",
      checkedAt: now,
      ...(live ? { pid: live.pid, entrypoint: live.entrypoint } : {}),
    };
  }

  connect(threadId) {
    return this.connection(threadId);
  }

  requireLifecycleOpen(threadId) {
    this.store.thread(threadId);
  }

  requireDispatchReady(threadId) {
    const thread = this.store.thread(threadId);
    if (thread.archived || thread.missing) {
      throw new AppError("会话已归档或不可用", 409);
    }
  }

  async checkActiveTurn(threadId) {
    const flight = this.inFlight.get(threadId);
    return flight?.turnId || null;
  }

  transcript(threadId) {
    this.store.thread(threadId);
    return readClaudeTranscript(this.claudeHome, threadId);
  }

  async history(threadId) {
    const thread = this.store.thread(threadId);
    const saved = readClaudeTranscript(this.claudeHome, threadId);
    const live = readLiveClaudeSessions(this.claudeHome, { checkPid: this.checkPid }).get(threadId);
    const flight = this.inFlight.get(threadId);
    const desktopBusy = !flight && live?.status === "busy";
    const active = Boolean(flight) || desktopBusy;
    const now = Date.now();

    return {
      ...saved,
      threadId,
      source: "desktop",
      resumeState: "resumed",
      runtime: active ? "active" : "idle",
      canSend: !thread.archived && !thread.missing && !active,
      canQueue: false,
      canAttemptSend: !thread.archived && !thread.missing && !desktopBusy,
      canStop: Boolean(flight),
      canCompact: false,
      canAttemptCompact: false,
      hint: desktopBusy ? "该会话正在 Claude 桌面端运行中，请等待本轮完成后再继续发送。" : "",
      outbox: [],
      pendingRequests: [],
      asyncQuestions: [],
      connection: { status: "connected", checkedAt: now },
      activeTurnId: flight?.turnId || null,
      latestTurnId: flight?.turnId || saved.turnTiming?.turnId || null,
      latestTurnStatus: active ? "inProgress" : (saved.turnTiming?.status || "completed"),
      checkedAt: now,
    };
  }

  getReceipt(threadId, requestId) {
    if (!UUID_RE.test(requestId || "")) return null;
    const row = this.store.db.prepare("SELECT * FROM claude_dispatches WHERE id=? AND thread_id=?").get(requestId, threadId);
    if (!row) return null;
    const status = row.status === "pending" && !this.inFlight.has(threadId) ? "unknown" : row.status;
    return {
      requestId: row.id,
      status,
      ...(row.turn_id ? { turnId: row.turn_id } : {}),
      ...(row.code ? { code: row.code } : {}),
      ...(row.error ? { error: row.error } : {}),
    };
  }

  async checkReceipt(threadId, requestId) {
    this.store.thread(threadId);
    if (!UUID_RE.test(requestId || "")) throw new AppError("无效的请求编号", 400);
    const existing = this.getReceipt(threadId, requestId);
    if (!existing) return { requestId, status: "not_found" };
    return existing;
  }

  buildCliEnv() {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith("CLAUDECODE") || key.startsWith("CLAUDE_CODE_")) continue;
      if (value !== undefined) env[key] = value;
    }
    if (this.baseUrl) {
      env.ANTHROPIC_BASE_URL = this.baseUrl;
      if (!env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = this.apiKey || "local";
    } else if (this.apiKey) {
      env.ANTHROPIC_API_KEY = this.apiKey;
    }
    return env;
  }

  buildCliArgs({ sessionId = null, model = null, text }) {
    const args = ["-p", "--output-format", "stream-json", "--verbose"];
    if (sessionId) args.push("--resume", sessionId);
    const resolvedModel = model || this.defaultModel;
    if (resolvedModel) args.push("--model", resolvedModel);
    if (this.permissionMode) args.push("--permission-mode", this.permissionMode);
    if (this.baseUrl) {
      // Claude Code's ~/.claude/settings.json env block overrides parent process.env.
      // Pass an inline --settings override so the configured gateway (e.g. 127.0.0.1:3425)
      // takes precedence while keeping the user's other settings, skills and hooks intact.
      const envOverride = {
        ANTHROPIC_BASE_URL: this.baseUrl,
        ANTHROPIC_AUTH_TOKEN: this.apiKey || "",
      };
      args.push("--settings", JSON.stringify({ env: envOverride }));
    }
    if (this.mcpConfig && existsSync(this.mcpConfig)) {
      args.push("--strict-mcp-config", "--mcp-config", this.mcpConfig);
    }
    args.push("--", text);
    return args;
  }

  async send(threadId, input) {
    const thread = this.store.thread(threadId);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new AppError("消息内容无效", 400);
    }
    const requestId = typeof input.requestId === "string" && UUID_RE.test(input.requestId)
      ? input.requestId : randomUUID();
    const text = typeof input.text === "string" ? input.text : "";
    if (!text.trim() || text.length > 16000) {
      throw new AppError("请输入 1–16000 字的消息内容", 400);
    }
    if (Array.isArray(input.attachments) && input.attachments.length > 0) {
      throw new AppError("Claude 连接首版暂不支持发送附件，请先发送纯文字", 409);
    }

    const digest = textHash(text);
    const existing = this.store.db.prepare("SELECT * FROM claude_dispatches WHERE id=?").get(requestId);
    if (existing) {
      if (existing.thread_id !== threadId || existing.text_hash !== digest) {
        throw new AppError("此请求编号已用于另一笔提交", 409);
      }
      return this.getReceipt(threadId, requestId);
    }

    if (thread.archived || thread.missing) {
      throw new AppError("会话已归档或不可用", 409);
    }

    const live = readLiveClaudeSessions(this.claudeHome, { checkPid: this.checkPid }).get(threadId);
    if (live?.status === "busy") {
      return {
        requestId,
        status: "rejected",
        code: "desktop_busy",
        error: "该会话正在 Claude 桌面端运行中，请等待本轮完成后再继续发送。",
      };
    }
    if (this.inFlight.has(threadId)) {
      return {
        requestId,
        status: "rejected",
        code: "thread_busy",
        error: "上一条消息仍在执行中，请稍候。",
      };
    }

    const cwd = thread.cwd && existsSync(thread.cwd) && statSync(thread.cwd).isDirectory()
      ? thread.cwd : process.cwd();
    const now = Date.now();
    this.store.db.prepare(
      "INSERT INTO claude_dispatches(id, thread_id, text, text_hash, status, created_at, updated_at) VALUES(?,?,?,?,?,?,?)",
    ).run(requestId, threadId, text, digest, "pending", now, now);

    const turnPlaceholder = randomUUID();
    const flight = { requestId, turnId: turnPlaceholder, proc: null, startedAt: now };
    this.inFlight.set(threadId, flight);
    this.sending.add(threadId);

    const model = thread.savedModelSettings?.model || null;
    const args = this.buildCliArgs({ sessionId: threadId, model, text });
    const env = this.buildCliEnv();

    try {
      const outcome = await this.runner({
        claudeBin: this.claudeBin,
        cwd,
        args,
        env,
        onSpawn: proc => { flight.proc = proc; },
      });
      const finishedAt = Date.now();
      if (outcome.ok) {
        const finalTurnId = outcome.turnId || turnPlaceholder;
        this.store.db.prepare(
          "UPDATE claude_dispatches SET status='accepted', turn_id=?, code=NULL, error=NULL, updated_at=? WHERE id=?",
        ).run(finalTurnId, finishedAt, requestId);
        try { this.onSync(); } catch { /* ignore */ }
        try { this.onAccepted?.(threadId, finalTurnId); } catch { /* ignore */ }
        return { requestId, status: "accepted", turnId: finalTurnId };
      }
      const status = outcome.code === "claude_timeout" ? "unknown" : "rejected";
      this.store.db.prepare(
        "UPDATE claude_dispatches SET status=?, code=?, error=?, updated_at=? WHERE id=?",
      ).run(status, outcome.code || "claude_turn_failed", outcome.error || null, finishedAt, requestId);
      try { this.onSync(); } catch { /* ignore */ }
      return { requestId, status, code: outcome.code, ...(outcome.error ? { error: outcome.error } : {}) };
    } finally {
      if (this.inFlight.get(threadId) === flight) this.inFlight.delete(threadId);
      this.sending.delete(threadId);
    }
  }

  async stop(threadId, input) {
    this.store.thread(threadId);
    const requestId = typeof input?.requestId === "string" && UUID_RE.test(input.requestId)
      ? input.requestId : randomUUID();
    const flight = this.inFlight.get(threadId);
    if (!flight?.proc) {
      const receipt = { requestId, status: "not_running", code: "no_pocket_turn" };
      this.stopReceipts.set(`${threadId}:${requestId}`, receipt);
      return receipt;
    }
    try { flight.proc.kill("SIGINT"); } catch { /* ignore */ }
    setTimeout(() => { try { flight.proc?.kill("SIGTERM"); } catch { /* ignore */ } }, 1500).unref?.();
    const receipt = { requestId, status: "stopped", turnId: flight.turnId };
    this.stopReceipts.set(`${threadId}:${requestId}`, receipt);
    return receipt;
  }

  async answer() { throw new AppError("Claude 连接暂不支持远程问答卡片", 409); }
  async respond() { throw new AppError("Claude 连接暂不支持远程权限审批卡片", 409); }
  getResponseReceipt() { throw new AppError("找不到响应记录", 404); }
  async compact() { throw new AppError("Claude 连接暂不支持远程压缩", 409); }
  getCompactionReceipt() { throw new AppError("找不到压缩记录", 404); }
  editQueued() { throw new AppError("Claude 连接未使用 Pocket 待发队列", 409); }
  cancelQueued() { throw new AppError("Claude 连接未使用 Pocket 待发队列", 409); }
  async dispatchQueued() { throw new AppError("Claude 连接未使用 Pocket 待发队列", 409); }
  pauseQueued() { throw new AppError("Claude 连接未使用 Pocket 待发队列", 409); }
  async resumeQueue() { throw new AppError("Claude 连接未使用 Pocket 待发队列", 409); }

  startQueue() {}
  stopQueue() {}

  close() {
    for (const flight of this.inFlight.values()) {
      try { flight.proc?.kill("SIGTERM"); } catch { /* ignore */ }
    }
    this.inFlight.clear();
  }
}

export class ClaudeLifecycleService {
  constructor(store, desktop, onSync) {
    this.store = store;
    this.desktop = desktop;
    this.onSync = onSync;
    this.blocked = new Set();
    this.operations = new Map();
    this.onBlockedChange = null;
    this.renamePending = () => false;
    this.modelPending = () => false;
  }

  options() {
    const projects = this.store.catalog().projects || [];
    const locations = [];
    const seen = new Set();
    for (const p of projects) {
      for (const dir of p.paths || []) {
        if (!dir || seen.has(dir) || !existsSync(dir)) continue;
        seen.add(dir);
        locations.push({ projectId: p.id, projectName: p.name, cwd: dir, label: p.name });
      }
    }
    return { available: true, canCreate: locations.length > 0, locations };
  }

  list() {
    return { operations: [...this.operations.values()].slice(-20) };
  }

  async get(id) {
    const op = this.operations.get(id);
    if (!op) throw new AppError("找不到这项操作记录", 404);
    return op;
  }

  async cancel(id) {
    const op = this.operations.get(id);
    if (!op) throw new AppError("找不到这项操作记录", 404);
    return op;
  }

  startCreate(input) {
    if (!input || typeof input !== "object") throw new AppError("创建参数无效", 400);
    const cwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
    const initialQuery = typeof input.initialQuery === "string" ? input.initialQuery.trim() : "";
    const allowedCwds = new Set(this.options().locations.map(l => l.cwd));
    if (!cwd || !allowedCwds.has(cwd)) throw new AppError("请选择已登记的工作目录", 400);
    if (!initialQuery) throw new AppError("新建 Claude 会话请填写第一句消息", 400);

    const requestId = typeof input.requestId === "string" && UUID_RE.test(input.requestId)
      ? input.requestId : randomUUID();
    const existing = this.operations.get(requestId);
    if (existing) return existing;

    const op = {
      id: requestId,
      kind: "create",
      status: "pending",
      cwd,
      createdAt: Date.now(),
    };
    this.operations.set(requestId, op);

    const args = this.desktop.buildCliArgs({ text: initialQuery });
    const env = this.desktop.buildCliEnv();
    void this.desktop.runner({ claudeBin: this.desktop.claudeBin, cwd, args, env }).then(outcome => {
      if (outcome.ok && outcome.sessionId) {
        try { this.onSync(); } catch { /* ignore */ }
        op.status = "completed";
        op.threadId = outcome.sessionId;
        try { op.thread = this.store.thread(outcome.sessionId); } catch { /* ignore */ }
        op.completedAt = Date.now();
      } else {
        op.status = "failed";
        op.error = outcome.error || "创建 Claude 会话未成功";
        op.completedAt = Date.now();
      }
    });
    return op;
  }

  startArchive() {
    throw new AppError("Claude 会话的归档与恢复请在 Claude 桌面端操作", 409);
  }

  start() {}
  stop() {}
}

export class ClaudeRenameService {
  active() { return null; }
  async inspect(id) { return { threadId: id, editable: false, supported: false }; }
  async get() { throw new AppError("Claude 会话暂不支持远程改名", 404); }
  start() { throw new AppError("Claude 会话暂不支持远程改名", 409); }
  stop() {}
}

export class ClaudeAutomations {
  enrich(catalog) { return catalog; }
  details() { return { automations: [] }; }
}
