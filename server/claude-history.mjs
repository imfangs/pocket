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
import { userAttachmentEnvelope } from "../shared/user-attachment-envelope.mjs";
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
  // Preserve leading/trailing newlines on Pocket attachment envelopes so attachments.enrich() can strip them cleanly.
  if (userAttachmentEnvelope(text)) return text;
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

const WRAP_UP_ACTION_LABELS = {
  commit: "提交代码",
  create_pr: "创建 PR",
  merge: "合并 PR",
  fix_ci: "修复 CI",
  address_comments: "处理评审意见",
  resolve_conflicts: "解决冲突",
  verify: "验证",
  archive: "归档会话",
  new_session: "开启新会话",
};

const MAX_QUESTIONS_PER_CALL = 10;
const MAX_OPTIONS_PER_QUESTION = 20;

function extractAssistantQuestions(content) {
  if (!Array.isArray(content)) return [];
  const results = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || block.type !== "tool_use") continue;
    const toolUseId = typeof block.id === "string" && block.id.trim() ? block.id.trim() : null;
    const input = block.input && typeof block.input === "object" ? block.input : null;
    if (!toolUseId || !input) continue;

    if (block.name === "AskUserQuestion" && Array.isArray(input.questions)) {
      const items = [];
      for (const q of input.questions.slice(0, MAX_QUESTIONS_PER_CALL)) {
        if (!q || typeof q !== "object") continue;
        const title = typeof q.question === "string" ? q.question.trim().slice(0, 8000) : "";
        if (!title) continue;
        const header = typeof q.header === "string" && q.header.trim() ? q.header.trim().slice(0, 120) : null;
        const rawOptions = Array.isArray(q.options) ? q.options : [];
        const options = [];
        const seenLabels = new Set();
        for (const opt of rawOptions.slice(0, MAX_OPTIONS_PER_QUESTION)) {
          const label = typeof opt === "string"
            ? opt.trim()
            : (opt && typeof opt === "object" && typeof opt.label === "string" ? opt.label.trim() : "");
          if (!label || seenLabels.has(label)) continue;
          seenLabels.add(label);
          const description = opt && typeof opt === "object" && typeof opt.description === "string"
            ? opt.description.trim().slice(0, 1000)
            : "";
          options.push({ label: label.slice(0, 2000), description });
        }
        items.push({ title, header, options, multiSelect: Boolean(q.multiSelect) });
      }
      if (items.length) {
        results.push({ kind: "ask_user_question", toolUseId, items });
      }
    } else if (block.name === "mcp__ccd_turn__wrap_up" && input.stop !== true) {
      const ask = typeof input.ask === "string" ? input.ask.trim().slice(0, 8000) : "";
      if (!ask) continue;
      const rawActions = Array.isArray(input.actions) ? input.actions : [];
      const options = [];
      const seenLabels = new Set();
      for (const act of rawActions.slice(0, MAX_OPTIONS_PER_QUESTION)) {
        if (!act || typeof act !== "object") continue;
        let label = "";
        if (typeof act.action === "string" && Object.hasOwn(WRAP_UP_ACTION_LABELS, act.action)) {
          label = WRAP_UP_ACTION_LABELS[act.action];
        } else if (typeof act.label === "string") {
          label = act.label.trim();
        }
        if (!label || seenLabels.has(label)) continue;
        seenLabels.add(label);
        options.push({ label: label.slice(0, 2000), description: "" });
      }
      results.push({
        kind: "wrap_up",
        toolUseId,
        items: [{ title: ask, header: null, options, multiSelect: false }],
      });
    }
  }
  return results;
}

function extractToolResultMap(content) {
  if (!Array.isArray(content)) return null;
  let map = null;
  for (const block of content) {
    if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
    const id = typeof block.tool_use_id === "string" && block.tool_use_id.trim() ? block.tool_use_id.trim() : null;
    if (!id) continue;
    let text = "";
    if (typeof block.content === "string") {
      text = block.content;
    } else if (Array.isArray(block.content)) {
      text = block.content
        .filter(item => item && typeof item === "object" && item.type === "text" && typeof item.text === "string")
        .map(item => item.text)
        .join("\n");
    }
    if (!map) map = new Map();
    map.set(id, { text: text.trim(), isError: block.is_error === true });
  }
  return map;
}

function parseAskUserQuestionAnswerText(rawResultText) {
  if (typeof rawResultText !== "string") return "";
  const prefix = "Your questions have been answered:";
  const idx = rawResultText.indexOf(prefix);
  if (idx < 0) return "";
  let body = rawResultText.slice(idx + prefix.length).trim();
  const suffixIdx = body.lastIndexOf(". You can now continue");
  if (suffixIdx >= 0) body = body.slice(0, suffixIdx).trim();
  if (!body) return "";
  const pairs = [];
  const re = /"((?:\\.|[^"\\])*)"\s*=\s*"((?:\\.|[^"\\])*)"/g;
  let match;
  while ((match = re.exec(body)) !== null) {
    const unescape = value => value.replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
    const q = unescape(match[1]);
    const a = unescape(match[2]);
    if (a) pairs.push({ question: q, answer: a });
  }
  if (!pairs.length) return "";
  if (pairs.length === 1) return pairs[0].answer;
  return pairs.map((pair, i) => `${i + 1}. ${pair.answer}`).join("\n");
}

function formatQuestionGroupText(group) {
  const hasDescriptions = group.items.some(item => item.options.some(opt => opt.description));
  return group.items
    .map(item => {
      const heading = hasDescriptions && item.header && !item.title.startsWith(item.header)
        ? `**${item.header}**：${item.title}`
        : item.title;
      const lines = [heading];
      for (const opt of item.options) {
        if (hasDescriptions && opt.description) {
          lines.push(`- **${opt.label}**：${opt.description}`);
        } else {
          lines.push(`- ${opt.label}`);
        }
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

function claudeQuestionKey(sessionId, turnId, toolUseId, index) {
  return createHash("sha256")
    .update(`claude-question\0${sessionId || ""}\0${turnId || ""}\0${toolUseId}\0${index}`)
    .digest("hex");
}

const IGNORED_ACTIVITY_TOOLS = new Set(["mcp__ccd_turn__wrap_up", "AskUserQuestion"]);

function classifyClaudeTool(name, input) {
  if (typeof name !== "string" || !name || IGNORED_ACTIVITY_TOOLS.has(name)) return null;
  if (name === "Bash") {
    const command = typeof input?.command === "string" ? input.command : "";
    if (/\bgit\s+status\b/.test(command)) return { kind: "command", label: "git-status" };
    if (/\bgit\s+commit\b/.test(command)) return { kind: "command", label: "git-commit" };
    if (/\bgit\s+push\b/.test(command)) return { kind: "command", label: "git-publish" };
    if (/\b(npm|pnpm|yarn)\s+(run\s+)?build\b|\btsc\b|\bvite\s+build\b/.test(command)) return { kind: "command", label: "build" };
    if (/\b(test|pytest|vitest|jest)\b/.test(command)) return { kind: "command", label: "test" };
    return { kind: "command", label: "command" };
  }
  if (name === "Read") return { kind: "tool", label: "read" };
  if (name === "Glob" || name === "Grep" || name === "WebSearch" || name === "WebFetch") {
    return { kind: "tool", label: "search" };
  }
  if (name === "Edit" || name === "Write" || name === "NotebookEdit") {
    return { kind: "file", label: "file" };
  }
  if (name === "Agent" || name === "Workflow") {
    return { kind: "delegation", label: "delegation" };
  }
  return { kind: "tool", label: "tool" };
}

function extractAssistantToolUses(content) {
  if (!Array.isArray(content)) return [];
  const tools = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type !== "tool_use" && block.type !== "server_tool_use") continue;
    const classified = classifyClaudeTool(block.name, block.input);
    if (!classified) continue;
    const id = typeof block.id === "string" && block.id.trim() ? block.id.trim() : null;
    tools.push({ id, kind: classified.kind, label: classified.label });
  }
  return tools;
}

function clampEventTime(value, observedAt) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const floored = Math.floor(value);
  if (floored <= 0) return null;
  return Math.min(floored, observedAt);
}

function validActivityMessageId(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) return null;
  if (/[\x00-\x1f\x7f]/.test(value)) return null;
  return value;
}

function parseUsageTotal(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const field = value => {
    if (value === undefined || value === null) return 0;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const input = field(usage.input_tokens);
  const cacheRead = field(usage.cache_read_input_tokens);
  const cacheCreate = field(usage.cache_creation_input_tokens);
  const output = field(usage.output_tokens);
  if (input === null || cacheRead === null || cacheCreate === null || output === null) return null;
  const total = input + cacheRead + cacheCreate + output;
  return total > 0 ? total : null;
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
    } else if ((block.type === "tool_use" || block.type === "server_tool_use") && block.name !== "mcp__ccd_turn__wrap_up") {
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

export function parseClaudeJsonl(rawText, { limit = 80, before = null, sessionId = "" } = {}) {
  const lines = typeof rawText === "string" ? rawText.split("\n") : [];
  const rawMessages = [];
  const turnDurations = new Map();
  const failuresByTurn = new Map();
  const toolUseMessageIds = new Set();
  const questionGroupsById = new Map();
  const deferredWrapUpByTurn = new Map();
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
  const pendingTools = new Map();
  let toolSeq = 0;
  let turnLastEventAt = null;
  let turnLastActionAt = null;
  let turnLastMessageAt = null;
  let turnLatestAction = null;
  let latestUsage = null;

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
        if (ts) {
          lastTurnCompletedAt = ts;
          if (tid && tid === lastTurnId) {
            turnLastEventAt = turnLastEventAt === null ? ts : Math.max(turnLastEventAt, ts);
          }
        }
      }
      continue;
    }

    if (obj.isSidechain === true || obj.isMeta === true) continue;

    if (type === "user") {
      const toolResults = extractToolResultMap(obj.message?.content);
      if (toolResults) {
        for (const [toolUseId, result] of toolResults) {
          const pending = pendingTools.get(toolUseId);
          if (pending) {
            pendingTools.delete(toolUseId);
            if (ts) {
              turnLastActionAt = turnLastActionAt === null ? ts : Math.max(turnLastActionAt, ts);
              turnLastEventAt = turnLastEventAt === null ? ts : Math.max(turnLastEventAt, ts);
              turnLatestAction = {
                kind: pending.kind,
                state: result.isError ? "failed" : "completed",
                at: ts,
                label: pending.label,
              };
            }
          }
          const group = questionGroupsById.get(toolUseId);
          if (group && group.kind === "ask_user_question" && !group.answered) {
            group.answered = true;
            const answerSummary = !result.isError ? parseAskUserQuestionAnswerText(result.text) : "";
            if (answerSummary) {
              const clippedAns = clipText(answerSummary);
              rawMessages.push({
                id: typeof obj.uuid === "string" && obj.uuid ? `${obj.uuid}:ans:${toolUseId}` : `ua-${i}-${toolUseId}`,
                role: "user",
                text: clippedAns.text,
                ...(clippedAns.truncated ? { truncated: true } : {}),
                ...(ts ? { timestamp: ts } : {}),
                turnId: group.turnId,
              });
            }
          }
        }
      }
      const text = extractUserText(obj.message?.content);
      if (!text) continue;
      const turnId = (typeof obj.turnPromptId === "string" && obj.turnPromptId) ||
        (typeof obj.promptId === "string" && obj.promptId) ||
        (typeof obj.uuid === "string" && obj.uuid) ||
        `turn-${i}`;
      currentTurnId = turnId;
      lastTurnId = turnId;
      lastTurnStartedAt = ts ?? null;
      lastTurnCompletedAt = null;
      lastTurnFailed = false;
      pendingTools.clear();
      turnLastEventAt = ts ?? null;
      turnLastActionAt = null;
      turnLastMessageAt = null;
      turnLatestAction = null;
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
      const questionCalls = extractAssistantQuestions(obj.message?.content);
      const toolUses = extractAssistantToolUses(obj.message?.content);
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
        if (ts) {
          lastTurnCompletedAt = ts;
          if (turnId === lastTurnId) {
            turnLastEventAt = turnLastEventAt === null ? ts : Math.max(turnLastEventAt, ts);
          }
        }
        continue;
      }

      const usageTotal = parseUsageTotal(obj.message?.usage);
      if (usageTotal !== null) {
        latestUsage = { usedTokens: usageTotal, model: reqModel || msgModel || model };
      }

      if (hasToolUse) {
        if (apiMsgId) toolUseMessageIds.add(apiMsgId);
        // Mark any earlier split-line assistant row from the same message.id or same turn as having tool_use.
        let matched = false;
        if (apiMsgId) {
          for (let j = rawMessages.length - 1; j >= 0; j--) {
            if (rawMessages[j].role === "assistant" && !rawMessages[j].isQuestion && rawMessages[j]._apiMsgId === apiMsgId) {
              rawMessages[j]._hasToolUse = true;
              matched = true;
            }
          }
        }
        if (!matched) {
          for (let j = rawMessages.length - 1; j >= 0; j--) {
            if (rawMessages[j].role === "assistant" && !rawMessages[j].isQuestion && rawMessages[j].turnId === turnId) {
              rawMessages[j]._hasToolUse = true;
              break;
            }
          }
        }
        lastTurnCompletedAt = null;
      }

      if (text) {
        const effectiveHasToolUse = hasToolUse || (apiMsgId !== null && toolUseMessageIds.has(apiMsgId));
        const clipped = clipText(text);
        const msgId = typeof obj.uuid === "string" && obj.uuid ? obj.uuid : `a-${i}`;
        rawMessages.push({
          id: msgId,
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
        if (turnId === lastTurnId && ts) {
          turnLastMessageAt = turnLastMessageAt === null ? ts : Math.max(turnLastMessageAt, ts);
          turnLastEventAt = turnLastEventAt === null ? ts : Math.max(turnLastEventAt, ts);
          const validMid = validActivityMessageId(msgId);
          if (validMid) {
            turnLatestAction = {
              kind: "message",
              state: "updated",
              at: ts,
              label: "message",
              messageId: validMid,
            };
          }
        }
      }

      if (toolUses.length > 0 && turnId === lastTurnId) {
        for (const tool of toolUses) {
          if (tool.id) {
            pendingTools.set(tool.id, {
              kind: tool.kind,
              label: tool.label,
              startedAt: ts ?? null,
              seq: ++toolSeq,
            });
          }
          if (ts) {
            turnLastActionAt = turnLastActionAt === null ? ts : Math.max(turnLastActionAt, ts);
            turnLastEventAt = turnLastEventAt === null ? ts : Math.max(turnLastEventAt, ts);
            turnLatestAction = {
              kind: tool.kind,
              state: "started",
              at: ts,
              label: tool.label,
            };
          }
        }
      }

      for (const call of questionCalls) {
        if (questionGroupsById.has(call.toolUseId)) continue;
        const msgId = `q:${call.toolUseId}`;
        const formatted = formatQuestionGroupText(call);
        const clippedQ = clipText(formatted);
        const group = {
          ...call,
          msgId,
          turnId,
          timestamp: ts,
          answered: false,
          message: {
            id: msgId,
            role: "assistant",
            text: clippedQ.text,
            _fullText: formatted,
            ...(clippedQ.truncated ? { truncated: true } : {}),
            ...(ts ? { timestamp: ts } : {}),
            turnId,
            isQuestion: true,
            phase: "final_answer",
          },
        };
        questionGroupsById.set(call.toolUseId, group);
        if (call.kind === "wrap_up") {
          // Defer wrap_up question card to the end of its turn so the closing prose renders above it.
          deferredWrapUpByTurn.set(turnId, group);
        } else {
          rawMessages.push(group.message);
        }
      }
    }
  }

  // Insert deferred wrap_up question messages immediately after the last message of their turn.
  if (deferredWrapUpByTurn.size > 0) {
    const lastIdxByTurn = new Map();
    for (let i = 0; i < rawMessages.length; i++) {
      lastIdxByTurn.set(rawMessages[i].turnId, i);
    }
    const insertions = [];
    for (const [turnId, group] of deferredWrapUpByTurn) {
      const idx = lastIdxByTurn.has(turnId) ? lastIdxByTurn.get(turnId) + 1 : rawMessages.length;
      insertions.push({ idx, group });
    }
    insertions.sort((a, b) => b.idx - a.idx);
    for (const { idx, group } of insertions) {
      rawMessages.splice(idx, 0, group.message);
    }
  }

  // Assign assistant phase per turn: intermediate segments are commentary (foldable),
  // and the last non-question assistant text in each turn without trailing tool_use is final_answer.
  const lastAssistantIdxByTurn = new Map();
  for (let i = 0; i < rawMessages.length; i++) {
    if (rawMessages[i].role === "assistant" && !rawMessages[i].isQuestion) {
      lastAssistantIdxByTurn.set(rawMessages[i].turnId, i);
    }
  }
  const fullTextByMsg = new WeakMap();
  const allMessages = rawMessages.map((msg, idx) => {
    if (msg.role !== "assistant") return msg;
    const fullText = msg._fullText ?? msg.text;
    if (msg.isQuestion) {
      const cleaned = { ...msg, phase: "final_answer" };
      delete cleaned._fullText;
      fullTextByMsg.set(cleaned, fullText);
      return cleaned;
    }
    const isLastInTurn = lastAssistantIdxByTurn.get(msg.turnId) === idx;
    const phase = isLastInTurn && !msg._hasToolUse ? "final_answer" : "commentary";
    const duration = isLastInTurn ? turnDurations.get(msg.turnId) : undefined;
    const cleaned = { ...msg, phase };
    delete cleaned._hasToolUse;
    delete cleaned._apiMsgId;
    delete cleaned._fullText;
    if (Number.isFinite(duration) && duration >= 0) cleaned.turnDurationMs = duration;
    fullTextByMsg.set(cleaned, fullText);
    return cleaned;
  });

  // Build actionable asyncQuestions for unanswered questions in the latest turn only.
  const asyncQuestions = [];
  if (lastTurnId) {
    for (const group of questionGroupsById.values()) {
      if (group.turnId !== lastTurnId || group.answered) continue;
      if (group.kind === "wrap_up" && deferredWrapUpByTurn.get(lastTurnId) !== group) continue;
      for (let qIdx = 0; qIdx < group.items.length; qIdx++) {
        const item = group.items[qIdx];
        asyncQuestions.push({
          id: `${group.toolUseId}:${qIdx}`,
          key: claudeQuestionKey(sessionId, group.turnId, group.toolUseId, qIdx),
          turnId: group.turnId,
          sourceMessageId: group.msgId,
          title: item.title,
          options: item.options.map(o => o.label),
          ...(item.header ? { _header: item.header } : {}),
          _groupSize: group.items.length,
        });
      }
    }
  }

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

  let activeOperation = null;
  if (lastTurnId && turnStatus === "inProgress" && pendingTools.size > 0) {
    let newest = null;
    for (const op of pendingTools.values()) {
      if (!newest) {
        newest = op;
      } else {
        const opStart = op.startedAt ?? -1;
        const newestStart = newest.startedAt ?? -1;
        if (opStart > newestStart || (opStart === newestStart && op.seq > newest.seq)) {
          newest = op;
        }
      }
    }
    if (newest) {
      activeOperation = {
        kind: newest.kind,
        startedAt: clampEventTime(newest.startedAt, observedAt),
      };
    }
  }

  let clampedLatestAction = null;
  if (turnLatestAction) {
    const at = clampEventTime(turnLatestAction.at, observedAt);
    if (at !== null) {
      if (turnLatestAction.kind === "message") {
        const mid = validActivityMessageId(turnLatestAction.messageId);
        if (mid) {
          clampedLatestAction = {
            kind: "message",
            state: "updated",
            at,
            label: "message",
            messageId: mid,
          };
        }
      } else {
        clampedLatestAction = {
          kind: turnLatestAction.kind,
          state: turnLatestAction.state,
          at,
          label: turnLatestAction.label,
        };
      }
    }
  }

  const clampedLastEventAt = clampEventTime(turnLastEventAt, observedAt);
  const clampedLastActionAt = clampEventTime(turnLastActionAt, observedAt);
  const clampedLastMessageAt = clampEventTime(turnLastMessageAt, observedAt);

  const runtimeActivity = lastTurnId ? {
    turnId: lastTurnId,
    lastEventAt: clampedLastEventAt,
    lastActionAt: clampedLastActionAt,
    lastMessageAt: clampedLastMessageAt,
    activeOperation,
    ...(clampedLatestAction ? { latestAction: clampedLatestAction } : {}),
  } : null;

  const clampedTurnStartedAt = clampEventTime(lastTurnStartedAt, observedAt);
  const recordedTurn = lastTurnId && clampedLastEventAt !== null && clampedLastEventAt > 0 ? {
    turnId: lastTurnId,
    status: turnStatus === "inProgress" ? (clampedLatestAction ? "activity" : "started") : turnStatus,
    at: clampedLastEventAt,
    ...(clampedTurnStartedAt !== null ? { startedAt: Math.min(clampedTurnStartedAt, clampedLastEventAt) } : {}),
    ...(turnStatus === "inProgress" && clampedLatestAction ? { action: clampedLatestAction.kind } : {}),
  } : undefined;

  let contextUsage = null;
  if (latestUsage && latestUsage.usedTokens > 0) {
    const contextWindow = (latestUsage.model || model || "").toLowerCase().includes("[1m]") ? 1000000 : 200000;
    const usedTokens = Math.round(latestUsage.usedTokens);
    contextUsage = {
      usedTokens,
      contextWindow,
      remainingTokens: Math.max(0, contextWindow - usedTokens),
      percent: Math.min(100, Math.round((usedTokens / contextWindow) * 1000) / 10),
    };
  }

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
    runtimeActivity,
    ...(recordedTurn ? { recordedTurn } : {}),
    contextUsage,
    turnFailures: [...failuresByTurn.values()].slice(-30),
    asyncQuestions,
    hasPendingQuestions: asyncQuestions.length > 0,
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
      runtimeActivity: null,
      contextUsage: null,
      turnFailures: [],
      asyncQuestions: [],
      checkedAt: Date.now(),
      [POCKET_CONTENT]: { known: false },
    };
  }
  const { raw, stat } = readClaudeJsonlFile(file, MAX_JSONL_BYTES);
  const parsed = parseClaudeJsonl(raw, { limit, before, sessionId });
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
    runtimeActivity: parsed.runtimeActivity,
    ...(parsed.recordedTurn ? { recordedTurn: parsed.recordedTurn } : {}),
    contextUsage: parsed.contextUsage,
    turnFailures: parsed.turnFailures,
    asyncQuestions: parsed.asyncQuestions,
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
      ...(res.recordedTurn ? { recordedTurn: res.recordedTurn } : {}),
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
