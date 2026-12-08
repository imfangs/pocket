import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
import { join } from "node:path";
import { readLocalUnreadState, readRecordedTurnState } from "./unread.mjs";
import { readMessageActivity } from "./message-time.mjs";
import { readSourceScope } from "./source-scope.mjs";
import { readCodexPinOrder } from "./codex-pins.mjs";
import { projectSettingKeys, unreadSettingKeys, readDesktopSettings } from "./desktop-settings.mjs";
import { POCKET_CONTENT, DESKTOP_READ } from "./pocket-content.mjs";

const separator = (s) => /^[-—–_\s]{3,}$/.test(s);
const reasoningEfforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
function savedModelSettings(row) {
  const model = typeof row.model === "string" && row.model.length <= 120 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(row.model) && row.model.trim()
    ? row.model.trim() : null;
  const effort = reasoningEfforts.has(row.reasoning_effort) ? row.reasoning_effort : null;
  return model || effort ? { model, effort } : null;
}
export function readCodexSource(codexHome) {
  const file = join(codexHome, "state_5.sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 2000");
    db.exec("BEGIN");
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(threads)")
        .all()
        .map((x) => x.name),
    );
    for (const field of [
      "id",
      "title",
      "cwd",
      "archived",
      "created_at",
      "updated_at",
      "source",
    ]) {
      if (!columns.has(field))
        throw new Error(`Codex 数据结构已变化，缺少 ${field}`);
    }
    const settingsKeys = [...projectSettingKeys, ...unreadSettingKeys];
    if (!columns.has("thread_section_id")) settingsKeys.push("pinned-thread-ids");
    const global = readDesktopSettings(codexHome, settingsKeys);
    const unread = readLocalUnreadState(global, codexHome);
    const optional = (f, fallback = "NULL") =>
      columns.has(f) ? `"${f}"` : `${fallback} AS "${f}"`;
    // Check the JS Date range in SQLite, before node:sqlite converts a possibly oversized integer.
    const createdAtMs = columns.has("created_at_ms")
      ? "CASE WHEN typeof(created_at_ms) = 'integer' AND created_at_ms BETWEEN 1 AND 8640000000000000 THEN created_at_ms END"
      : "NULL";
    const rows = db
      .prepare(
        `SELECT id, title, cwd, archived, created_at, ${createdAtMs} AS created_at_ms, updated_at, source,
      ${["name", "thread_source", "agent_path", "project_id", "updated_at_ms", "git_branch", "rollout_path", "model", "reasoning_effort"].map((f) => optional(f)).join(", ")}
      FROM threads`,
      )
      .all();
    const scope = readSourceScope(db, rows);
    const locals = global["local-projects"] || {};
    const order = global["project-order"] || Object.keys(locals);
    const projects = Object.values(locals)
      .map((p) => ({
        id: p.id,
        name: String(p.name || p.id),
        paths: p.rootPaths || [],
        order: order.indexOf(p.id) < 0 ? 999 : order.indexOf(p.id),
        separator: separator(String(p.name || "")),
      }))
      .sort((a, b) => a.order - b.order);
    const hostKey = `local:${codexHome}`;
    const migration =
      global["app-server-project-id-by-legacy-project-id-by-host"]?.[hostKey] ||
      {};
    const reverseMigration = Object.fromEntries(
      Object.entries(migration).map(([a, b]) => [b, a]),
    );
    const assignment = global["thread-project-assignments"] || {};
    const pinOrder = readCodexPinOrder(db, columns, global);
    const projectless = new Set(global["projectless-thread-ids"] || []);
    const threads = scope.visibleRows
      .map((r) => {
        const a = assignment[r.id];
        const nativeId = reverseMigration[r.project_id] || r.project_id;
        const projectId = a ? (a.projectKind === "local" ? a.projectId : null)
          : projectless.has(r.id) ? null : nativeId || null;
        const project = projects.find((p) => p.id === projectId);
        const title = String(r.name || r.title || "未命名会话")
          .split("\n")[0]
          .slice(0, 220);
        const hasUnreadTurn = unread.available ? unread.ids.has(r.id) : null;
        const recordedTurnState = hasUnreadTurn && !r.archived && !separator(title)
          ? readRecordedTurnState(codexHome, r.id, r.rollout_path) : undefined;
        const savedSettings = savedModelSettings(r);
        const activity = readMessageActivity(codexHome, r.id, r.rollout_path);
        return {
          id: r.id,
          hostId: "local",
          title,
          cwd: r.cwd,
          projectId,
          projectName: project?.name || "无项目",
          archived: !!r.archived,
          pinned: pinOrder.has(r.id),
          pinnedOrder: pinOrder.get(r.id) ?? -1,
          separator: separator(title),
          source: r.source,
          createdAt: r.created_at_ms ?? r.created_at * 1000,
          // Keep native metadata time for compatibility; it is not message activity.
          updatedAt: r.updated_at_ms || r.updated_at * 1000,
          ...activity,
          branch: r.git_branch || null,
          ...(savedSettings ? { savedModelSettings: savedSettings } : {}),
          hasUnreadTurn,
          needsInput: hasUnreadTurn === true && recordedTurnState === "ended",
          ...(recordedTurnState ? { recordedTurnState } : {}),
        };
      });
    // Native unread and rollout content are separate files. Recheck the
    // selected namespace after the scan instead of pairing an old false with
    // content that arrived during it. Private evidence is never serialized.
    let after;
    try { after = readLocalUnreadState(readDesktopSettings(codexHome, unreadSettingKeys), codexHome); }
    catch { /* An unavailable namespace cannot acknowledge any content. */ }
    if (unread.explicit && after?.explicit && unread.source === "desktop-v1" && after.source === "desktop-v1") {
      for (const thread of threads) {
        if (!unread.ids.has(thread.id) && !after.ids.has(thread.id) && thread[POCKET_CONTENT]?.turnState === "ended")
          thread[DESKTOP_READ] = true;
      }
    }
    const result = {
      threads,
      projects,
      excludedThreadIds: scope.excludedThreadIds,
      excludedThreadStates: scope.excludedThreadStates,
      sourceInfo: {
        type: "codex-desktop-local",
        adapterVersion: 2,
        readOnly: true,
        syncedAt: Date.now(),
        databaseMtime: statSync(file).mtimeMs,
        total: threads.length,
        active: threads.filter((t) => !t.archived && !t.separator).length,
        archived: threads.filter((t) => t.archived && !t.separator).length,
        separators: threads.filter((t) => t.separator).length,
        ...scope.counts,
        unread: {
          available: unread.available,
          source: unread.source,
          pending: threads.filter(t => t.hasUnreadTurn && !t.archived && !t.separator && !t.needsInput).length,
        },
        scope: "本机 Codex 桌面会话；不含后台 exec、隐藏内部任务、子代理、云端和其他电脑",
      },
    };
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
