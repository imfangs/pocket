import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { POCKET_CONTENT } from "./pocket-content.mjs";
import { defaultDesktopRoots, isProcessAlive, readLiveClaudeSessions, UUID_RE } from "./claude-runtime.mjs";
import { claudeContentEvidence, hashClaudePath, parseClaudeJsonl } from "./claude-history.mjs";

const reasoningEfforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

function scanDesktopSessions(desktopRoots) {
  const byCliId = new Map();
  const deletedCliIds = new Set();
  for (const root of desktopRoots) {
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
        const dir = join(base, org.name, profile.name);
        let items;
        try { items = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const item of items) {
          if (item.name.startsWith("deleted_")) {
            const idPart = item.name.slice("deleted_".length);
            if (UUID_RE.test(idPart)) deletedCliIds.add(idPart);
            continue;
          }
          if (!item.isFile() || !item.name.startsWith("local_") || !item.name.endsWith(".json")) continue;
          let data;
          try { data = JSON.parse(readFileSync(join(dir, item.name), "utf8")); } catch { continue; }
          const cliId = typeof data?.cliSessionId === "string" ? data.cliSessionId.trim() : "";
          if (!UUID_RE.test(cliId)) continue;
          const prev = byCliId.get(cliId);
          const activity = Number(data.lastActivityAt || data.createdAt || 0);
          if (prev && prev.lastActivityAt > activity) continue;
          byCliId.set(cliId, {
            cliSessionId: cliId,
            desktopId: typeof data.sessionId === "string" ? data.sessionId : null,
            title: typeof data.title === "string" ? data.title.trim() : "",
            cwd: typeof data.cwd === "string" ? data.cwd : (typeof data.originCwd === "string" ? data.originCwd : ""),
            archived: data.isArchived === true,
            createdAt: Number(data.createdAt || 0) || null,
            lastActivityAt: activity || null,
            lastFocusedAt: Number(data.lastFocusedAt || 0) || null,
            model: typeof data.model === "string" ? data.model.trim() : null,
            permissionMode: typeof data.permissionMode === "string" ? data.permissionMode : null,
            needsAction: data.postTurnSummary?.needs_action === true || data.postTurnSummary?.asks_user === true,
          });
        }
      }
    }
  }
  return { byCliId, deletedCliIds };
}

function scanProjectJsonls(claudeHome) {
  const projectsDir = join(claudeHome, "projects");
  const byId = new Map();
  if (!existsSync(projectsDir)) return byId;
  let dirs;
  try { dirs = readdirSync(projectsDir, { withFileTypes: true }); } catch { return byId; }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const fullDir = join(projectsDir, dir.name);
    let files;
    try { files = readdirSync(fullDir, { withFileTypes: true }); } catch { continue; }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      const id = file.name.slice(0, -".jsonl".length);
      if (!UUID_RE.test(id)) continue;
      const path = join(fullDir, file.name);
      try {
        const stat = statSync(path, { bigint: true });
        if (!stat.isFile()) continue;
        byId.set(id, { id, path, stat, projectFolder: dir.name });
      } catch { /* ignore */ }
    }
  }
  return byId;
}

function buildProjectMap(cwds) {
  const unique = [...new Set(cwds.filter(Boolean))];
  const baseCounts = new Map();
  for (const dir of unique) {
    const base = basename(dir) || dir;
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }
  const map = new Map();
  unique.forEach((dir, index) => {
    const base = basename(dir) || dir;
    const parent = basename(dirname(dir));
    const name = (baseCounts.get(base) || 0) > 1 && parent ? `${parent}/${base}` : base;
    map.set(dir, {
      id: `claude-proj-${hashClaudePath(dir)}`,
      name,
      paths: [dir],
      order: index,
      separator: false,
    });
  });
  return map;
}

function savedModelSettings(model, effort) {
  const m = typeof model === "string" && model.length <= 120 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(model) && model.trim()
    ? model.trim() : null;
  const e = typeof effort === "string" && reasoningEfforts.has(effort.toLowerCase()) ? effort.toLowerCase() : null;
  return m || e ? { model: m, effort: e } : null;
}

export function readClaudeSource({
  claudeHome,
  desktopRoots = defaultDesktopRoots(),
  checkPid = isProcessAlive,
  now = Date.now,
}) {
  const { byCliId: desktopById, deletedCliIds } = scanDesktopSessions(desktopRoots);
  const liveById = readLiveClaudeSessions(claudeHome, { checkPid });
  const jsonlById = scanProjectJsonls(claudeHome);

  const candidateIds = new Set([...desktopById.keys(), ...liveById.keys(), ...jsonlById.keys()]);
  const rawItems = [];

  for (const id of candidateIds) {
    const desktop = desktopById.get(id) || null;
    const live = liveById.get(id) || null;
    const jsonl = jsonlById.get(id) || null;
    if (!desktop && !live && deletedCliIds.has(id)) continue;

    let parsed = null;
    let pocketContent = { known: false };
    if (jsonl && Number(jsonl.stat.size) <= 64 * 1024 * 1024) {
      try {
        const raw = readFileSync(jsonl.path, "utf8");
        parsed = parseClaudeJsonl(raw, { limit: 1 });
        pocketContent = claudeContentEvidence(jsonl.path, jsonl.stat, parsed.latestAssistant);
      } catch {
        parsed = null;
      }
    }

    // Ignore empty orphan JSONLs with no visible messages and no desktop/live presence
    if (!desktop && !live && (!parsed || parsed.totalMessages === 0)) continue;

    const cwd = desktop?.cwd || live?.cwd || parsed?.cwd || "";
    const titleRaw =
      desktop?.title ||
      parsed?.customTitle ||
      live?.name ||
      parsed?.agentName ||
      parsed?.lastPrompt ||
      parsed?.firstUserText ||
      "未命名会话";
    const title = String(titleRaw).split("\n")[0].trim().slice(0, 220) || "未命名会话";
    const mtimeMs = jsonl ? Math.floor(Number(jsonl.stat.mtimeNs) / 1_000_000) : 0;
    const createdAt = desktop?.createdAt || parsed?.firstTimestamp || live?.startedAt || mtimeMs || now();
    const updatedAt = Math.max(
      desktop?.lastActivityAt || 0,
      live?.statusUpdatedAt || 0,
      parsed?.lastTimestamp || 0,
      mtimeMs || 0,
      createdAt,
    );
    const lastMessageAt = parsed?.lastTimestamp || desktop?.lastActivityAt || mtimeMs || updatedAt;
    const archived = desktop?.archived === true;
    const isBusy = live?.status === "busy";
    const hasUnreadTurn = !archived && !isBusy && (
      desktop?.needsAction === true ||
      (desktop?.lastActivityAt && desktop?.lastFocusedAt && desktop.lastActivityAt > desktop.lastFocusedAt + 1000)
    );
    const modelSettings = savedModelSettings(desktop?.model || parsed?.model, parsed?.effort);

    rawItems.push({
      id,
      cwd,
      title,
      archived,
      createdAt,
      updatedAt,
      lastMessageAt,
      branch: parsed?.gitBranch || null,
      hasUnreadTurn: Boolean(hasUnreadTurn),
      needsInput: desktop?.needsAction === true,
      savedModelSettings: modelSettings,
      source: live?.entrypoint || (desktop ? "claude-desktop" : "claude-cli"),
      [POCKET_CONTENT]: pocketContent,
    });
  }

  rawItems.sort((a, b) => b.updatedAt - a.updatedAt);
  const projectMap = buildProjectMap(rawItems.map(item => item.cwd));
  const projects = [...projectMap.values()];

  const threads = rawItems.map(item => {
    const project = item.cwd ? projectMap.get(item.cwd) : null;
    return {
      id: item.id,
      hostId: "local",
      title: item.title,
      cwd: item.cwd,
      projectId: project ? project.id : null,
      projectName: project ? project.name : null,
      archived: item.archived,
      pinned: false,
      pinnedOrder: -1,
      separator: false,
      source: item.source,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      lastMessageAt: item.lastMessageAt,
      branch: item.branch,
      hasUnreadTurn: item.hasUnreadTurn,
      needsInput: item.needsInput,
      ...(item.savedModelSettings ? { savedModelSettings: item.savedModelSettings } : {}),
      [POCKET_CONTENT]: item[POCKET_CONTENT],
    };
  });

  const active = threads.filter(t => !t.archived).length;
  const archivedCount = threads.length - active;

  return {
    threads,
    projects,
    sourceInfo: {
      syncedAt: now(),
      active,
      archived: archivedCount,
      total: threads.length,
      provider: "claude",
    },
  };
}
