import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const projectSettingKeys = [
  'local-projects', 'project-order', 'thread-project-assignments', 'projectless-thread-ids',
  'app-server-project-id-by-legacy-project-id-by-host',
];
const atomBucket = 'electron-persisted-atom-state';
const unreadAtom = 'unread-thread-ids-by-host-v1';
export const unreadSettingKeys = ['electron-thread-read-state-v1', atomBucket];
const allowedKeys = new Set([...projectSettingKeys, ...unreadSettingKeys, 'pinned-thread-ids']);

function parseValue(text, key) {
  try { return JSON.parse(text); }
  catch {
    // Keep a damaged read marker explicitly unknown, including when a legacy marker also exists.
    if (unreadSettingKeys.includes(key)) return null;
    throw new Error('Codex 桌面设置数据无效');
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStringList = value => Array.isArray(value) && value.every(item => typeof item === 'string');

function checkedSettings(settings) {
  for (const key of projectSettingKeys) {
    if (!Object.hasOwn(settings, key)) continue;
    const value = settings[key];
    const list = key === 'project-order' || key === 'projectless-thread-ids';
    if (!(list ? isStringList(value) : isRecord(value))) throw new Error('Codex 桌面设置数据无效');
    if (key === 'local-projects' && Object.values(value).some(project => !isRecord(project) ||
        typeof project.id !== 'string' || !project.id || (project.rootPaths != null && !isStringList(project.rootPaths)))) {
      throw new Error('Codex 桌面设置数据无效');
    }
  }
  return settings;
}

// Both stores return the former JSON shape to callers. A deleted SQLite row
// stays absent even if an old JSON export still contains a value for it.
export function readDesktopSettings(codexHome, keys) {
  if (keys.some(key => !allowedKeys.has(key))) throw new Error('Unsupported desktop setting');
  const path = join(codexHome, '.codex-global-state.sqlite');
  const result = {};
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    const legacy = parseValue(readFileSync(join(codexHome, '.codex-global-state.json'), 'utf8'));
    if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) throw new Error('Codex 桌面设置数据无效');
    for (const key of keys) {
      if (key === atomBucket) {
        if (legacy[key] && Object.hasOwn(legacy[key], unreadAtom)) result[key] = { [unreadAtom]: legacy[key][unreadAtom] };
      } else if (Object.hasOwn(legacy, key)) result[key] = legacy[key];
    }
    return checkedSettings(result);
  }

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 2000; BEGIN');
    const get = db.prepare('SELECT value FROM settings WHERE scope = ? AND key = ?');
    for (const key of keys) {
      const row = key === atomBucket ? get.get('atom', unreadAtom) : get.get('global', key);
      if (row) result[key] = key === atomBucket ? { [unreadAtom]: parseValue(row.value, key) } : parseValue(row.value, key);
    }
    db.exec('COMMIT');
    return checkedSettings(result);
  } finally { db.close(); }
}
