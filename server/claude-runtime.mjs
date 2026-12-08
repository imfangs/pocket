import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function defaultDesktopRoots(home = homedir()) {
  return [
    join(home, "Library/Application Support/Claude-3p"),
    join(home, "Library/Application Support/Claude"),
  ];
}

export function readLiveClaudeSessions(claudeHome, { checkPid = isProcessAlive } = {}) {
  const sessionsDir = join(claudeHome, "sessions");
  const byId = new Map();
  if (!existsSync(sessionsDir)) return byId;
  let entries;
  try {
    entries = readdirSync(sessionsDir);
  } catch {
    return byId;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const full = join(sessionsDir, name);
    let data;
    try {
      data = JSON.parse(readFileSync(full, "utf8"));
    } catch {
      continue;
    }
    const sessionId = typeof data?.sessionId === "string" ? data.sessionId.trim() : "";
    const pid = Number(data?.pid);
    if (!UUID_RE.test(sessionId) || !checkPid(pid)) continue;
    const updatedAt = Number(data.statusUpdatedAt || data.updatedAt || data.startedAt || 0);
    const existing = byId.get(sessionId);
    if (existing && existing.statusUpdatedAt > updatedAt) continue;
    byId.set(sessionId, {
      sessionId,
      pid,
      status: typeof data.status === "string" ? data.status : "unknown",
      statusUpdatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
      startedAt: Number.isFinite(Number(data.startedAt)) ? Number(data.startedAt) : 0,
      cwd: typeof data.cwd === "string" ? data.cwd : "",
      name: typeof data.name === "string" ? data.name : "",
      hostSessionId: typeof data.hostSessionId === "string" ? data.hostSessionId : null,
      entrypoint: typeof data.entrypoint === "string" ? data.entrypoint : "",
      version: typeof data.version === "string" ? data.version : "",
      messagingSocketPath: typeof data.messagingSocketPath === "string" ? data.messagingSocketPath : null,
    });
  }
  return byId;
}

export function discoverClaudeBinary({
  envBin = process.env.NAVIGATOR_CLAUDE_BIN,
  desktopRoots = defaultDesktopRoots(),
  home = homedir(),
} = {}) {
  if (typeof envBin === "string" && envBin.trim() && existsSync(envBin.trim())) {
    return envBin.trim();
  }
  // Prefer the newest bundled Claude Desktop Code CLI binary so model/gateway behavior matches Desktop.
  const candidates = [];
  for (const root of desktopRoots) {
    const base = join(root, "claude-code");
    if (!existsSync(base)) continue;
    try {
      for (const ver of readdirSync(base)) {
        const verDir = join(base, ver);
        let hashes;
        try { hashes = readdirSync(verDir); } catch { continue; }
        for (const hash of hashes) {
          const bin = join(verDir, hash, "claude.app/Contents/MacOS/claude");
          try {
            const st = statSync(bin);
            if (st.isFile()) candidates.push({ bin, mtimeMs: st.mtimeMs });
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }
  if (candidates.length) {
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0].bin;
  }
  const localBin = join(home, ".local/bin/claude");
  if (existsSync(localBin)) return localBin;
  return "claude";
}

export function createClaudeTaskStatusReader({
  claudeHome,
  isDispatching = () => false,
  checkPid = isProcessAlive,
  now = Date.now,
}) {
  return async ({ threadIds = [] } = {}) => {
    const checkedAt = now();
    const live = readLiveClaudeSessions(claudeHome, { checkPid });
    const states = threadIds.map(threadId => {
      if (isDispatching(threadId)) {
        return { threadId, status: "running", statusSource: "desktop", checkedAt };
      }
      const entry = live.get(threadId);
      if (entry) {
        const status = entry.status === "busy" ? "running"
          : entry.status === "idle" ? "idle"
          : "unknown";
        return { threadId, status, statusSource: "desktop", checkedAt };
      }
      return { threadId, status: "idle", statusSource: "rollout", checkedAt };
    });
    return { available: true, checkedAt, states };
  };
}
