import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  POCKET_CONTENT,
  EMPTY_CONTENT_VERSION,
  assistantContentVersion,
  contentEvidence,
  contentFileVersion,
} from "./pocket-content.mjs";
import { UUID_RE } from "./claude-runtime.mjs";

const MAX_MESSAGE_CHARS = 16000;
const MAX_JSONL_BYTES = 128 * 1024 * 1024;

function stripSystemTags(raw) {
  if (typeof raw !== "string") return "";
  let text = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "");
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

function extractUserText(content) {
  if (typeof content === "string") {
    return stripSystemTags(content);
  }
  if (!Array.isArray(content)) return "";
  // Skip pure tool_result user turns (internal tool plumbing, not user prompts)
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      const cleaned = stripSystemTags(block.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join("\n\n").trim();
}

function extractAssistantText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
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

export function findClaudeSessionFile(claudeHome, sessionId) {
  if (typeof sessionId !== "string" || !UUID_RE.test(sessionId)) return null;
  const projectsDir = resolve(join(claudeHome, "projects"));
  if (!existsSync(projectsDir)) return null;
  const filename = `${sessionId}.jsonl`;
  let dirs;
  try {
    dirs = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    const candidate = resolve(join(projectsDir, entry.name, filename));
    if (!candidate.startsWith(projectsDir + sep)) continue;
    try {
      const st = statSync(candidate);
      if (st.isFile()) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

export function parseClaudeJsonl(rawText, { limit = 80, before = null } = {}) {
  const lines = typeof rawText === "string" ? rawText.split("\n") : [];
  const rawMessages = [];
  const turnDurations = new Map();
  let customTitle = null;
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

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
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
      if (!firstUserText) firstUserText = text;
      const clipped = clipText(text);
      rawMessages.push({
        id: typeof obj.uuid === "string" && obj.uuid ? obj.uuid : `u-${i}`,
        role: "user",
        text: clipped.text,
        ...(clipped.truncated ? { truncated: true } : {}),
        ...(ts ? { timestamp: ts } : {}),
        turnId,
        ...(typeof obj.promptId === "string" && UUID_RE.test(obj.promptId) ? { clientMessageId: obj.promptId } : {}),
      });
      continue;
    }

    if (type === "assistant") {
      if (typeof obj.requestedModel === "string" && obj.requestedModel.trim()) model = obj.requestedModel.trim();
      else if (typeof obj.message?.model === "string" && obj.message.model.trim()) model = obj.message.model.trim();
      if (typeof obj.effort === "string" && obj.effort.trim()) effort = obj.effort.trim();
      const extracted = extractAssistantText(obj.message?.content);
      const text = typeof extracted === "string" ? extracted : extracted.text;
      const hasToolUse = typeof extracted === "object" && extracted.hasToolUse;
      if (!text) continue;
      const turnId = currentTurnId || (typeof obj.uuid === "string" && obj.uuid) || `turn-${i}`;
      const clipped = clipText(text);
      rawMessages.push({
        id: typeof obj.uuid === "string" && obj.uuid ? obj.uuid : `a-${i}`,
        role: "assistant",
        text: clipped.text,
        ...(clipped.truncated ? { truncated: true } : {}),
        ...(ts ? { timestamp: ts } : {}),
        turnId,
        _hasToolUse: hasToolUse,
      });
      if (ts) lastTurnCompletedAt = ts;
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
  const allMessages = rawMessages.map((msg, idx) => {
    if (msg.role !== "assistant") return msg;
    const isLastInTurn = lastAssistantIdxByTurn.get(msg.turnId) === idx;
    const phase = isLastInTurn && !msg._hasToolUse ? "final_answer" : "commentary";
    const duration = isLastInTurn ? turnDurations.get(msg.turnId) : undefined;
    const cleaned = { ...msg, phase };
    delete cleaned._hasToolUse;
    if (Number.isFinite(duration) && duration >= 0) cleaned.turnDurationMs = duration;
    return cleaned;
  });

  // Latest assistant for PocketContent read watermark
  let latestAssistant = null;
  for (let i = allMessages.length - 1; i >= 0; i--) {
    if (allMessages[i].role === "assistant") {
      latestAssistant = allMessages[i];
      break;
    }
  }

  // Cursor pagination: cursor is a positive integer index (exclusive upper bound)
  const total = allMessages.length;
  let end = total;
  if (before !== null && before !== undefined) {
    const parsed = Number(before);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= total) {
      end = parsed;
    }
  }
  const safeLimit = Math.max(1, Math.min(80, Number(limit) || 80));
  const start = Math.max(0, end - safeLimit);
  const slice = allMessages.slice(start, end);
  const hasMore = start > 0;
  const nextBefore = hasMore ? String(start) : null;

  const turnTiming = lastTurnId ? {
    turnId: lastTurnId,
    startedAt: lastTurnStartedAt || firstTimestamp || Date.now(),
    ...(lastTurnCompletedAt ? { completedAt: lastTurnCompletedAt } : {}),
    status: lastTurnCompletedAt ? "completed" : "inProgress",
  } : null;

  return {
    messages: slice,
    totalMessages: total,
    hasMore,
    nextBefore,
    customTitle,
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
  };
}

export function claudeContentEvidence(jsonlPath, stat, latestAssistant) {
  const version = latestAssistant
    ? assistantContentVersion(latestAssistant.id, latestAssistant.text, latestAssistant.phase)
    : EMPTY_CONTENT_VERSION;
  return contentEvidence(
    { known: true, version, messageId: latestAssistant ? latestAssistant.id : null },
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
      checkedAt: Date.now(),
      [POCKET_CONTENT]: { known: false },
    };
  }
  const stat = statSync(file, { bigint: true });
  if (Number(stat.size) > MAX_JSONL_BYTES) {
    throw new Error("Claude 会话记录过大，超出读取上限");
  }
  const raw = readFileSync(file, "utf8");
  const parsed = parseClaudeJsonl(raw, { limit, before });
  return {
    source: "rollout",
    messages: parsed.messages,
    hasMore: parsed.hasMore,
    nextBefore: parsed.nextBefore,
    turnTiming: parsed.turnTiming,
    checkedAt: Date.now(),
    model: parsed.model,
    effort: parsed.effort,
    cwd: parsed.cwd,
    [POCKET_CONTENT]: claudeContentEvidence(file, stat, parsed.latestAssistant),
  };
}

export class ClaudeHistoryPageReader {
  constructor(claudeHome) {
    this.claudeHome = claudeHome;
  }
  async read(_home, id, { before = null, limit = 80 } = {}) {
    const res = readClaudeTranscript(this.claudeHome, id, { before, limit });
    return {
      source: "rollout",
      messages: res.messages,
      hasMore: res.hasMore,
      nextBefore: res.nextBefore,
      cursor: res.nextBefore,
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
