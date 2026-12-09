import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { AppError } from "./store.mjs";
import { defaultDesktopRoots, UUID_RE } from "./claude-runtime.mjs";
import { scanDesktopSessions } from "./claude-source.mjs";

const MAX_PROMPT_FILE_BYTES = 32 * 1024;
const MAX_PROMPT_CHARS = 400;
const DEFAULT_CACHE_MS = 10000;
const DAY_NAMES = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

const pad = value => String(value).padStart(2, "0");

function parseBoundedIntList(raw, min, max) {
  if (!/^\d{1,2}(,\d{1,2})*$/.test(raw)) return null;
  const nums = raw.split(",").map(Number);
  if (nums.some(n => !Number.isInteger(n) || n < min || n > max)) return null;
  return [...new Set(nums)].sort((a, b) => a - b);
}

function parseCronDow(raw) {
  if (raw === "*") return null;
  const tokens = raw.split(",");
  const indices = new Set();
  for (const token of tokens) {
    if (/^[0-7]$/.test(token)) {
      const n = Number(token);
      indices.add(n === 0 || n === 7 ? 6 : n - 1);
      continue;
    }
    const range = /^([0-7])-([0-7])$/.exec(token);
    if (!range) return false;
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start > end) return false;
    for (let d = start; d <= end; d++) {
      indices.add(d === 0 || d === 7 ? 6 : d - 1);
    }
  }
  if (indices.size === 0) return false;
  return [...indices].sort((a, b) => a - b);
}

export function describeCronSchedule(cronExpression) {
  const raw = typeof cronExpression === "string"
    ? cronExpression.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim()
    : "";
  const fallback = () => ({
    scheduleLabel: raw ? raw.slice(0, 200) : "自定义安排",
    scheduleSupported: false,
  });
  if (!raw || raw.length > 200) return fallback();

  const parts = raw.split(/\s+/);
  if (parts.length !== 5) return fallback();
  const [minField, hourField, domField, monField, dowField] = parts;
  if (domField !== "*" || monField !== "*") return fallback();

  const minutes = parseBoundedIntList(minField, 0, 59);
  if (!minutes || minutes.length === 0) return fallback();

  let timeText = "";
  const hourRange = /^(\d{1,2})-(\d{1,2})$/.exec(hourField);
  if (hourRange) {
    if (minutes.length !== 1) return fallback();
    const h1 = Number(hourRange[1]);
    const h2 = Number(hourRange[2]);
    if (!Number.isInteger(h1) || !Number.isInteger(h2) || h1 < 0 || h2 > 23 || h1 >= h2) {
      return fallback();
    }
    const min = minutes[0];
    if (h2 - h1 >= 3) {
      timeText = `${pad(h1)}:${pad(min)}–${pad(h2)}:${pad(min)}，每小时一次`;
    } else {
      const times = [];
      for (let h = h1; h <= h2; h++) times.push(`${pad(h)}:${pad(min)}`);
      timeText = times.join("、");
    }
  } else {
    const hours = parseBoundedIntList(hourField, 0, 23);
    if (!hours || hours.length === 0 || hours.length * minutes.length > 24) return fallback();
    const consecutive = minutes.length === 1
      && hours.length > 3
      && hours.every((h, idx) => idx === 0 || h === hours[idx - 1] + 1);
    if (consecutive) {
      const min = minutes[0];
      timeText = `${pad(hours[0])}:${pad(min)}–${pad(hours.at(-1))}:${pad(min)}，每小时一次`;
    } else {
      const times = hours.flatMap(h => minutes.map(m => `${pad(h)}:${pad(m)}`));
      timeText = times.join("、");
    }
  }

  let frequency = "每天";
  if (dowField !== "*") {
    const dowIndices = parseCronDow(dowField);
    if (!Array.isArray(dowIndices) || dowIndices.length === 0) return fallback();
    frequency = `每周 ${dowIndices.map(i => DAY_NAMES[i]).join("、")}`;
  }

  return { scheduleLabel: `${frequency} ${timeText}`, scheduleSupported: true };
}

function readTaskPrompt(filePath) {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) return "";
  if (!isAbsolute(filePath) || !/\.(?:md|txt)$/i.test(filePath)) return "";
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_PROMPT_FILE_BYTES) return "";
    let content = readFileSync(filePath, "utf8");
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    content = content.replace(/^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/, "");
    const trimmed = content.trim();
    return trimmed.length > MAX_PROMPT_CHARS ? trimmed.slice(0, MAX_PROMPT_CHARS) : trimmed;
  } catch {
    return "";
  }
}

function sanitizeName(value, fallbackId) {
  const raw = typeof value === "string" ? value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim() : "";
  return (raw || fallbackId).slice(0, 240);
}

function readScheduledTaskEntries(desktopRoots) {
  const entries = [];
  for (const root of desktopRoots) {
    if (typeof root !== "string" || !root) continue;
    const base = join(root, "claude-code-sessions");
    if (!existsSync(base)) continue;
    let orgs;
    try { orgs = readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const org of orgs) {
      if (!org.isDirectory()) continue;
      let profiles;
      try { profiles = readdirSync(join(base, org.name), { withFileTypes: true }); } catch { continue; }
      for (const profile of profiles) {
        if (!profile.isDirectory()) continue;
        const file = join(base, org.name, profile.name, "scheduled-tasks.json");
        if (!existsSync(file)) continue;
        let data;
        try { data = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
        if (!Array.isArray(data?.scheduledTasks)) continue;
        for (const task of data.scheduledTasks) {
          if (task && typeof task === "object") entries.push(task);
        }
      }
    }
  }
  return entries;
}

function buildAutomationsSnapshot(desktopRoots) {
  const grouped = new Map();
  const seenPerThread = new Map();
  let localToCli = new Map();
  try {
    const scanned = scanDesktopSessions(desktopRoots);
    if (scanned?.byLocalId instanceof Map) localToCli = scanned.byLocalId;
  } catch {
    /* Fail-safe: keep empty mapping on unexpected filesystem errors. */
  }

  const rawTasks = readScheduledTaskEntries(desktopRoots);
  for (const task of rawTasks) {
    const id = typeof task.id === "string" ? task.id.trim() : "";
    if (!id) continue;
    const notifyId = typeof task.notifySessionId === "string" ? task.notifySessionId.trim() : "";
    if (!notifyId) continue;
    const threadId = UUID_RE.test(notifyId) ? notifyId : (localToCli.get(notifyId) || null);
    if (!threadId || !UUID_RE.test(threadId)) continue;

    let seen = seenPerThread.get(threadId);
    if (!seen) {
      seen = new Set();
      seenPerThread.set(threadId, seen);
    }
    if (seen.has(id)) continue;
    seen.add(id);

    const status = task.enabled === true ? "ACTIVE" : task.enabled === false ? "PAUSED" : "UNKNOWN";
    const schedule = describeCronSchedule(task.cronExpression);
    const automation = {
      id,
      name: sanitizeName(task.displayName, id),
      prompt: readTaskPrompt(task.filePath),
      status,
      ...schedule,
    };
    for (const key of ["createdAt", "updatedAt"]) {
      if (Number.isSafeInteger(task[key]) && task[key] >= 0 && task[key] <= 8640000000000000) {
        automation[key] = task[key];
      }
    }
    const rows = grouped.get(threadId) || [];
    rows.push(automation);
    grouped.set(threadId, rows);
  }

  for (const rows of grouped.values()) {
    rows.sort((a, b) => a.id.localeCompare(b.id));
  }
  return grouped;
}

export class ClaudeAutomations {
  constructor(desktopRoots, options = {}) {
    let roots;
    let opts;
    if (Array.isArray(desktopRoots)) {
      roots = desktopRoots;
      opts = options || {};
    } else if (typeof desktopRoots === "string") {
      roots = [desktopRoots];
      opts = options || {};
    } else if (desktopRoots && typeof desktopRoots === "object") {
      opts = desktopRoots;
      roots = Array.isArray(opts.desktopRoots) ? opts.desktopRoots : defaultDesktopRoots();
    } else {
      roots = defaultDesktopRoots();
      opts = options || {};
    }
    this.desktopRoots = roots;
    this.now = typeof opts.now === "function" ? opts.now : Date.now;
    this.cacheMs = Number.isFinite(opts.cacheMs) && opts.cacheMs >= 0 ? opts.cacheMs : DEFAULT_CACHE_MS;
    this.timeZone = typeof opts.timeZone === "string" && opts.timeZone
      ? opts.timeZone
      : (Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai");
    this.snapshot = new Map();
    this.lastAttemptAt = null;
  }

  refresh() {
    const now = this.now();
    if (this.lastAttemptAt !== null && now >= this.lastAttemptAt && now - this.lastAttemptAt < this.cacheMs) {
      return;
    }
    this.lastAttemptAt = now;
    try {
      this.snapshot = buildAutomationsSnapshot(this.desktopRoots);
    } catch {
      /* Preserve previous snapshot on unexpected failure. */
    }
  }

  enrich(catalog) {
    if (!catalog || !Array.isArray(catalog.threads)) return catalog;
    this.refresh();
    return {
      ...catalog,
      threads: catalog.threads.map(thread => {
        const { automationSummary: _previous, ...plain } = thread;
        const rows = this.snapshot.get(thread.id);
        if (!rows?.length) return plain;
        return {
          ...plain,
          automationSummary: {
            count: rows.length,
            activeCount: rows.filter(row => row.status === "ACTIVE").length,
            pausedCount: rows.filter(row => row.status === "PAUSED").length,
            stale: false,
          },
        };
      }),
    };
  }

  details(threadId) {
    if (typeof threadId !== "string" || !UUID_RE.test(threadId)) {
      throw new AppError("会话编号无效", 400);
    }
    this.refresh();
    return {
      available: true,
      stale: false,
      timeZone: this.timeZone,
      automations: (this.snapshot.get(threadId) || []).map(row => ({ ...row })),
    };
  }
}
