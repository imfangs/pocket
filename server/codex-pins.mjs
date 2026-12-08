// Codex state migration 0045 reserves this ID for the built-in Pinned section.
// User-defined sections can have the same display name.
const pinnedSectionId = '01984de2-8f74-7c91-a3b2-5c5e937cf318';

export function readCodexPinOrder(db, columns, globalState) {
  let ids;
  if (columns.has('thread_section_id')) {
    if (!db.prepare('SELECT 1 FROM thread_sections WHERE id = ?').get(pinnedSectionId))
      throw new Error('未能读取桌面置顶列表，缺少内置置顶分区');
    // Migration 0046 added explicit positions; before it the section used recency.
    const order = columns.has('section_position') ? 'section_position ASC, id ASC' : 'recency_at_ms DESC, id DESC';
    ids = db.prepare(`SELECT id FROM threads WHERE archived = 0 AND thread_section_id = ? ORDER BY ${order}`)
      .all(pinnedSectionId).map(row => row.id);
  } else if (columns.has('is_pinned') && !Object.hasOwn(globalState, 'pinned-thread-ids')) {
    // App-server migration 0043 stored native pins in this bit. Older desktop
    // clients can still explicitly own their (possibly empty) JSON pin list.
    ids = db.prepare('SELECT id FROM threads WHERE archived = 0 AND is_pinned = 1 ORDER BY recency_at_ms DESC, id DESC')
      .all().map(row => row.id);
  } else {
    ids = globalState['pinned-thread-ids'];
    if (!Array.isArray(ids)) throw new Error('未能读取桌面置顶列表，请检查客户端版本');
  }
  const positions = new Map();
  ids.forEach((id, index) => { if (!positions.has(id)) positions.set(id, index); });
  return positions;
}
