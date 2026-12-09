import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  POCKET_CONTENT,
  EMPTY_CONTENT_VERSION,
  assistantContentVersion,
  contentEvidence,
  contentFileVersion,
} from "./pocket-content.mjs";
import { turnFailureFromError } from "../shared/turn-failure.mjs";
import { UUID_RE } from "./claude-runtime.mjs";

const MAX_MESSAGE_CHARS = 16000;
const MAX_JSONL_BYTES = 128 * 1024 * 1024;
const MAX_PAGE_CHARS = 160000;
const MAX_PAGE_JSON_BYTES = 500000;
const SESSION_PATH_CACHE_MAX = 512;

const SKIP_HEAD_RE = /"type"\s*:\s*"(?:attachment|api-request|file-history(?:-snapshot)?|atis-latch)"/;
const RELEVANT_LINE_RE = /"type"\s*:\s*"(?:user|assistant|system|custom-title|ai-title|agent-name|last-prompt)"/;
const INTERRUPTED_USER_RE = /^\[Request interrupted by user[^\]]*\]$/i;
const COMPACT_CONTINUATION_PREFIX = "This session is being continued from a previous conversation";

const sessionPathCache = new Map();

function stripSystemTags(raw) {
  if (typeof raw !== "string") return "";
  let text = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "")
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, "");
  // Unwrap slash command envelope cleanly if it was an explicit user slash command
  const cmd = text.match(/<command-name>([^<]+)<\/command-name>(?:\s*<command-message>[^<]*<\/command-message>)?(?:\s*<command-args>([\s\S]*?)<\/command-args>)?/);
  if (cmd) {
    const before = text.slice(0, cmd.index).trim();
    const after = text.slice(cmd.index + cmd[0].length).trim();
    const name = cmd[1].trim();
    const args = (cmd[2] || "").trim();
    const formatted = args ? `${name} ${args}` : name;
    text = [before, formatted, after].filter(Boolean).join("\n\n");
  }
  return text.trim();
}

function isFilteredUserText(text) {
  if (!text) return true;
  if (INTERRUPTED_USER_RE.test(text)) return true;
  if (text.startsWith(COMPACT_CONTINUATION_PREFIX)) return true;
  return false;
}

function extractUserText(content) {
  if (typeof content === "string") {
    const cleaned = stripSystemTags(content);
    return isFilteredUserText(cleaned) ? "" : cleaned;
  }
  if (!Array.isArray(content)) return "";
  // Skip pure tool_result user turns (internal tool plumbing, not user prompts)
  const parts = [];
  let hasImage = false;
  let hasDocument = false;
  let hasToolResult = false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      const cleaned = stripSystemTags(block.text);
      if (cleaned && !isFilteredUserText(cleaned)) parts.push(cleaned);
    } else if (block.type === "image") {
      hasImage = true;
    } else if (block.type === "document") {
      hasDocument = true;
    } else if (block.type === "tool_result") {
      hasToolResult = true;
    }
  }
  const text = parts.join("\n\n").trim();
  if (text) return text;
  if (!hasToolResult && (hasImage || hasDocument)) {
    const placeholders = [];
    if (hasImage) placeholders.push("[图片]");
    if (hasDocument) placeholders.push("[附件]");
    return placeholders.join(" ");
  }
  return "";
}

function extractAssistantText(content) {
  if (typeof content === "string") return { text: content.trim(), hasToolUse: false };
  if (!Array.isArray(content)) return { text: "", hasToolUse: false };
  const parts = [];
  let hasToolUse = false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      const cleaned = block.text.trim();
      if (cleaned) parts.push(cleaned);
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      hasToolUse = true;
    }
  }
  return { text: parts.join("\n\n").trim(), hasToolUse };
}

function sanitizeModelName(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("<")) return null;
  return trimmed;
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

function clipText(text) {
  if (text.length <= MAX_MESSAGE_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_MESSAGE_CHARS), truncated: true };
}

function isContainedInProjects(realProjectsDir, candidate) {
  try {
    const realCandidate = realpathSync(candidate);
    if (!realCandidate.startsWith(realProjectsDir + sep)) return null;
    const st = statSync(realCandidate);
    if (!st.isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function setSessionPathCache(key, value) {
  sessionPathCache.delete(key);
  sessionPathCache.set(key, value);
  while (sessionPathCache.size > SESSION_PATH_CACHE_MAX) {
    sessionPathCache.delete(sessionPathCache.keys().next().value);
  }
}

export function findClaudeSessionFile(claudeHome, sessionId) {
  if (typeof sessionId !== "string" || !UUID_RE.test(sessionId)) return null;
  const projectsDir = resolve(join(claudeHome, "projects"));
  if (!existsSync(projectsDir)) return null;
  let realProjectsDir;
  try {
    realProjectsDir = realpathSync(projectsDir);
  } catch {
    return null;
  }
  const cacheKey = `${realProjectsDir}\0${sessionId}`;
  const cached = sessionPathCache.get(cacheKey);
  if (cached) {
    const verified = isContainedInProjects(realProjectsDir, cached);
    if (verified) {
      setSessionPathCache(cacheKey, verified);
      return verified;
    }
    sessionPathCache.delete(cacheKey);
  }
  const filename = `${sessionId}.jsonl`;
  let dirs;
  try {
    dirs = readdirSync(realProjectsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  let bestMtimeNs = -1n;
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    const candidate = resolve(join(realProjectsDir, entry.name, filename));
    if (!candidate.startsWith(realProjectsDir + sep)) continue;
    const verified = isContainedInProjects(realProjectsDir, candidate);
    if (!verified) continue;
    try {
      const st = statSync(verified, { bigint: true });
      if (st.isFile() && st.mtimeNs > bestMtimeNs) {
        best = verified;
        bestMtimeNs = st.mtimeNs;
      }
    } catch { /* ignore */ }
  }
  if (best) setSessionPathCache(cacheKey, best);
  return best;
}

export function readClaudeJsonlFile(filePath, maxBytes = MAX_JSONL_BYTES) {
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      throw new Error("Claude 会话记录不是普通文件");
    }
    if (Number(stat.size) > maxBytes) {
      throw new Error("Claude 会话记录过大，超出读取上限");
    }
    const raw = readFileSync(fd, "utf8");
    return { raw, stat };
  } finally {
    closeSync(fd);
  }
}

export function parseClaudeJsonl(rawText, { limit = 80, before = null } = {}) {
  const lines = typeof rawText === "string" ? rawText.split("\n") : [];
  const rawMessages = [];
  const turnDurations = new Map();
  const failuresByTurn = new Map();
  const toolUseMessageIds = new Set();
  let customTitle = null;
  let aiTitle = null;
  let agentName = null;
  let lastPrompt = null;
  let cwd = null;
  let gitBranch = null;
  let model = null;
  let effort = null;
  let currentTurnId = null;
  let lastTimestamp = null;
  let firstTimestamp = null;
  let firstUserText = null;
  let lastTurnId = null;
  let lastTurnStartedAt = null;
  let lastTurnCompletedAt = null;
  let lastTurnFailed = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const head = line.slice(0, 256);
    if (SKIP_HEAD_RE.test(head)) continue;
    if (!RELEVANT_LINE_RE.test(line)) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const type = obj.type;
    if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
    if (typeof obj.gitBranch === "string" && obj.gitBranch) gitBranch = obj.gitBranch;
    const ts = parseTimestamp(obj.timestamp) ?? parseTimestamp(obj.sentAtMs);
    if (ts) {
      if (firstTimestamp === null || ts < firstTimestamp) firstTimestamp = ts;
      if (lastTimestamp === null || ts > lastTimestamp) lastTimestamp = ts;
    }

    if (type === "custom-title" && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
      customTitle = obj.customTitle.trim();
      continue;
    }
    if (type === "ai-title" && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
      aiTitle = obj.aiTitle.trim();
      continue;
    }
    if (type === "agent-name" && typeof obj.agentName === "string" && obj.agentName.trim()) {
      agentName = obj.agentName.trim();
      continue;
    }
    if (type === "last-prompt" && typeof obj.lastPrompt === "string" && obj.lastPrompt.trim()) {
      lastPrompt = obj.lastPrompt.trim();
      continue;
    }
    if (type === "system") {
      if (obj.subtype === "turn_duration" && Number.isFinite(Number(obj.durationMs))) {
        const tid = obj.turnId || currentTurnId;
        if (tid) turnDurations.set(tid, Number(obj.durationMs));
        if (ts) lastTurnCompletedAt = ts;
      }
      continue;
    }

    if (obj.isSidechain === true || obj.isMeta === true) continue;

    if (type === "user") {
      const text = extractUserText(obj.message?.content);
      if (!text) continue;
      const turnId = (typeof obj.turnPromptId === "string" && obj.turnPromptId) ||
        (typeof obj.promptId === "string" && obj.promptId) ||
        (typeof obj.uuid === "string" && obj.uuid) ||
        `turn-${i}`;
      currentTurnId = turnId;
      lastTurnId = turnId;
      if (ts) lastTurnStartedAt = ts;
      lastTurnCompletedAt = null;
      lastTurnFailed = false;
      if (!firstUserText) firstUserText = text;
      const clipped = clipText(text);
      rawMessages.push({
        id: typeof obj.uuid === "string" && obj.uuid ? obj.uuid : `u-${i}`,
        role: "user",
        text: clipped.text,
        ...(clipped.truncated ? { truncated: true } : {}),
        ...(ts ? { timestamp: ts } : {}),
        turnId,
      });
      continue;
    }

    if (type === "assistant") {
      const reqModel = sanitizeModelName(obj.requestedModel);
      const msgModel = sanitizeModelName(obj.message?.model);
      if (reqModel) model = reqModel;
      else if (msgModel) model = msgModel;
      if (typeof obj.effort === "string" && obj.effort.trim()) effort = obj.effort.trim();

      const extracted = extractAssistantText(obj.message?.content);
      const text = extracted.text;
      const hasToolUse = extracted.hasToolUse;
      const turnId = currentTurnId || (typeof obj.uuid === "string" && obj.uuid) || `turn-${i}`;
      const apiMsgId = typeof obj.message?.id === "string" && obj.message.id ? obj.message.id : null;

      if (obj.isApiErrorMessage === true) {
        const failure = turnFailureFromError(
          turnId,
          {
            message: text || (typeof obj.error === "string" ? obj.error : "Claude API 请求失败"),
            code: typeof obj.error === "string" ? obj.error : "api_error",
          },
          ts ?? undefined,
        );
        if (failure) failuresByTurn.set(turnId, failure);
        if (!lastTurnId) lastTurnId = turnId;
        lastTurnFailed = true;
        if (ts) lastTurnCompletedAt = ts;
        continue;
      }

      if (hasToolUse) {
        if (apiMsgId) toolUseMessageIds.add(apiMsgId);
        // Mark any earlier split-line assistant row from the same message.id or same turn as having tool_use.
        let matched = false;
        if (apiMsgId) {
          for (let j = rawMessages.length - 1; j >= 0; j--) {
            if (rawMessages[j].role === "assistant" && rawMessages[j]._apiMsgId === apiMsgId) {
              rawMessages[j]._hasToolUse = true;
              matched = true;
            }
          }
        }
        if (!matched) {
          for (let j = rawMessages.length - 1; j >= 0; j--) {
            if (rawMessages[j].role === "assistant" && rawMessages[j].turnId === turnId) {
              rawMessages[j]._hasToolUse = true;
              break;
            }
          }
        }
        lastTurnCompletedAt = null;
      }

      if (!text) continue;
      const effectiveHasToolUse = hasToolUse || (apiMsgId !== null && toolUseMessageIds.has(apiMsgId));
      const clipped = clipText(text);
      rawMessages.push({
        id: typeof obj.uuid === "string" && obj.uuid ? obj.uuid : `a-${i}`,
        role: "assistant",
        text: clipped.text,
        _fullText: text,
        ...(clipped.truncated ? { truncated: true } : {}),
        ...(ts ? { timestamp: ts } : {}),
        turnId,
        _hasToolUse: effectiveHasToolUse,
        _apiMsgId: apiMsgId,
      });
      if (!effectiveHasToolUse && ts) {
        lastTurnCompletedAt = ts;
      } else if (effectiveHasToolUse) {
        lastTurnCompletedAt = null;
      }
    }
  }

  // Assign assistant phase per turn: intermediate segments are commentary (foldable),
  // and the last assistant text in each turn without trailing tool_use is final_answer.
  const lastAssistantIdxByTurn = new Map();
  for (let i = 0; i < rawMessages.length; i++) {
    if (rawMessages[i].role === "assistant") {
      lastAssistantIdxByTurn.set(rawMessages[i].turnId, i);
    }
  }
  const fullTextByMsg = new WeakMap();
  const allMessages = rawMessages.map((msg, idx) => {
    if (msg.role !== "assistant") return msg;
    const isLastInTurn = lastAssistantIdxByTurn.get(msg.turnId) === idx;
    const phase = isLastInTurn && !msg._hasToolUse ? "final_answer" : "commentary";
    const duration = isLastInTurn ? turnDurations.get(msg.turnId) : undefined;
    const fullText = msg._fullText ?? msg.text;
    const cleaned = { ...msg, phase };
    delete cleaned._hasToolUse;
    delete cleaned._apiMsgId;
    delete cleaned._fullText;
    if (Number.isFinite(duration) && duration >= 0) cleaned.turnDurationMs = duration;
    fullTextByMsg.set(cleaned, fullText);
    return cleaned;
  });

  // Latest assistant for PocketContent read watermark (keep untruncated fullText separately)
  let latestAssistant = null;
  for (let i = allMessages.length - 1; i >= 0; i--) {
    if (allMessages[i].role === "assistant") {
      const m = allMessages[i];
      latestAssistant = { ...m, fullText: fullTextByMsg.get(m) ?? m.text };
      break;
    }
  }

  // Cursor pagination: cursor is a positive integer index (exclusive upper bound),
  // bounded by message count, aggregate text length (160000 chars) and JSON size (500000 bytes).
  const total = allMessages.length;
  let end = total;
  if (before !== null && before !== undefined) {
    const parsed = Number(before);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= total) {
      end = parsed;
    }
  }
  const safeLimit = Math.max(1, Math.min(80, Number(limit) || 80));
  const floor = Math.max(0, end - safeLimit);
  const pickedReversed = [];
  let charBudget = 0;
  let jsonBytes = 2; // "[]"
  for (let idx = end - 1; idx >= floor; idx--) {
    const msg = allMessages[idx];
    const msgChars = msg.text.length;
    const msgBytes = Buffer.byteLength(JSON.stringify(msg)) + (pickedReversed.length > 0 ? 1 : 0);
    if (pickedReversed.length > 0 && (charBudget + msgChars > MAX_PAGE_CHARS || jsonBytes + msgBytes > MAX_PAGE_JSON_BYTES)) {
      break;
    }
    pickedReversed.push(msg);
    charBudget += msgChars;
    jsonBytes += msgBytes;
  }
  const slice = pickedReversed.reverse();
  const start = end - slice.length;
  const hasMore = start > 0;
  const nextBefore = hasMore ? String(start) : null;

  const observedAt = Date.now();
  const turnStatus = lastTurnFailed
    ? "failed"
    : lastTurnCompletedAt
      ? "completed"
      : "inProgress";
  const recordedDuration = lastTurnId ? turnDurations.get(lastTurnId) : undefined;
  const computedDuration = Number.isFinite(recordedDuration) && recordedDuration >= 0
    ? recordedDuration
    : (lastTurnCompletedAt && lastTurnStartedAt && lastTurnCompletedAt >= lastTurnStartedAt
        ? lastTurnCompletedAt - lastTurnStartedAt
        : null);

  const turnTiming = lastTurnId ? {
    turnId: lastTurnId,
    startedAt: lastTurnStartedAt || firstTimestamp || observedAt,
    ...(lastTurnCompletedAt ? { completedAt: lastTurnCompletedAt } : {}),
    durationMs: turnStatus === "inProgress" ? null : computedDuration,
    observedAt,
    status: turnStatus,
  } : null;

  return {
    messages: slice,
    totalMessages: total,
    hasMore,
    nextBefore,
    customTitle,
    aiTitle,
    agentName,
    lastPrompt,
    firstUserText,
    cwd,
    gitBranch,
    model,
    effort,
    firstTimestamp,
    lastTimestamp,
    latestAssistant,
    turnTiming,
    turnFailures: [...failuresByTurn.values()].slice(-30),
  };
}

export function claudeContentEvidence(jsonlPath, stat, latestAssistant, { visibleIncludesLatest = true, turnState = null } = {}) {
  const version = latestAssistant
    ? assistantContentVersion(latestAssistant.id, latestAssistant.fullText ?? latestAssistant.text, latestAssistant.phase)
    : EMPTY_CONTENT_VERSION;
  const readable = Boolean(latestAssistant ? (!latestAssistant.truncated && visibleIncludesLatest) : true);
  return contentEvidence(
    {
      known: true,
      version,
      messageId: latestAssistant ? latestAssistant.id : null,
      readable,
      ...(turnState ? { turnState } : {}),
    },
    jsonlPath,
    contentFileVersion(stat),
  );
}

export function readClaudeTranscript(claudeHome, sessionId, { limit = 80, before = null } = {}) {
  const file = findClaudeSessionFile(claudeHome, sessionId);
  if (!file) {
    return {
      source: "rollout",
      messages: [],
      hasMore: false,
      nextBefore: null,
      turnTiming: null,
      turnFailures: [],
      checkedAt: Date.now(),
      [POCKET_CONTENT]: { known: false },
    };
  }
  const { raw, stat } = readClaudeJsonlFile(file, MAX_JSONL_BYTES);
  const parsed = parseClaudeJsonl(raw, { limit, before });
  const visibleIncludesLatest = Boolean(
    parsed.latestAssistant && parsed.messages.some(m => m.id === parsed.latestAssistant.id),
  );
  const turnState = parsed.turnTiming
    ? (parsed.turnTiming.status === "inProgress" ? "running" : "ended")
    : "ended";
  return {
    source: "rollout",
    messages: parsed.messages,
    hasMore: parsed.hasMore,
    nextBefore: parsed.nextBefore,
    turnTiming: parsed.turnTiming,
    turnFailures: parsed.turnFailures,
    checkedAt: Date.now(),
    model: parsed.model,
    effort: parsed.effort,
    cwd: parsed.cwd,
    [POCKET_CONTENT]: claudeContentEvidence(file, stat, parsed.latestAssistant, {
      visibleIncludesLatest,
      turnState,
    }),
  };
}

export class ClaudeHistoryPageReader {
  constructor(claudeHome) {
    this.claudeHome = claudeHome;
  }
  async read(_home, id, { before = null, limit = 80 } = {}) {
    const res = readClaudeTranscript(this.claudeHome, id, { before, limit });
    const kind = before === null || before === undefined ? "recent" : "older";
    return {
      source: "rollout",
      messages: res.messages,
      hasMore: res.hasMore,
      nextCursor: res.nextBefore,
      page: { kind },
      turnTiming: res.turnTiming,
      checkedAt: res.checkedAt,
      [POCKET_CONTENT]: res[POCKET_CONTENT],
    };
  }
  async recent(_home, id) {
    return this.read(_home, id, { limit: 80 });
  }
}

export function hashClaudePath(cwd) {
  return createHash("sha256").update(String(cwd || "")).digest("hex").slice(0, 16);
}
