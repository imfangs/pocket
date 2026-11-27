import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readBridgeConfig } from './bridge-config.mjs';
import { runBridge } from './bridge-process.mjs';
import { AppError } from './store.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const helperPath = fileURLToPath(new URL('../bin/official-queue.py', import.meta.url));
const terminal = status => status === 'accepted' || status === 'rejected';
const textHash = text => createHash('sha256').update(text).digest('hex');
const conflict = () => new AppError('此请求编号已用于另一笔提交', 409);

function validBaseline(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
      typeof value.atStart !== 'boolean' || !Array.isArray(value.anchors) || value.anchors.length > 2 ||
      (!value.atStart && value.anchors.length !== 2)) return false;
  const seen = new Set();
  for (const anchor of value.anchors) {
    if (!anchor || typeof anchor !== 'object' || Object.keys(anchor).length !== 2 ||
        typeof anchor.turnId !== 'string' || !uuid.test(anchor.turnId) || typeof anchor.itemId !== 'string' ||
        !anchor.itemId.length || anchor.itemId.length > 512) return false;
    const key = JSON.stringify([anchor.turnId, anchor.itemId]);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function runOfficialQueue(payload) {
  return runBridge(payload, { command: readBridgeConfig().python, args: [helperPath], timeoutMs: 20000 });
}

/** Explicit submission to Codex's queued-input API, separate from Pocket's automatic outbox. */
export class OfficialQueue {
  constructor(store, desktop, codexHome, { enabled = process.env.NAVIGATOR_OFFICIAL_QUEUE === '1', run = runOfficialQueue } = {}) {
    Object.assign(this, { store, desktop, codexHome, enabled, run });
    this.probes = new Map();
    this.checks = new Map();
    this.adding = new Set();
    const db = store.db;
    this.hasLedger = enabled || !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='official_queue_items'").get();
    if (!this.hasLedger) return;
    db.exec(`CREATE TABLE IF NOT EXISTS official_queue_items(
      id TEXT PRIMARY KEY COLLATE NOCASE, thread_id TEXT NOT NULL, text TEXT NOT NULL, text_hash TEXT, baseline TEXT,
      status TEXT NOT NULL, queue_id TEXT, turn_id TEXT, open_status TEXT, revision INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS official_queue_threads ON official_queue_items(thread_id,created_at DESC);
      CREATE TRIGGER IF NOT EXISTS official_queue_guard_legacy BEFORE INSERT ON dispatches
      WHEN EXISTS(SELECT 1 FROM official_queue_items WHERE id=NEW.id)
      BEGIN SELECT RAISE(ABORT,'official_queue_id_reserved'); END;`);
    desktop.transaction(() => {
      const columns = new Set(db.prepare('PRAGMA table_info(official_queue_items)').all().map(col => col.name));
      if (!columns.has('text_hash')) db.exec('ALTER TABLE official_queue_items ADD COLUMN text_hash TEXT');
      if (!columns.has('baseline')) db.exec('ALTER TABLE official_queue_items ADD COLUMN baseline TEXT');
      if (!columns.has('open_status')) db.exec('ALTER TABLE official_queue_items ADD COLUMN open_status TEXT');
      const migrate = db.prepare(`UPDATE official_queue_items SET text_hash=?,
        text=CASE WHEN status IN ('accepted','rejected') THEN '' ELSE text END WHERE id=?`);
      for (const row of db.prepare('SELECT id,text FROM official_queue_items WHERE text_hash IS NULL').all()) {
        migrate.run(textHash(row.text), row.id);
      }
    });
  }
  advertised(id) {
    return this.enabled || this.hasLedger && !!this.store.db.prepare('SELECT 1 FROM official_queue_items WHERE thread_id=? LIMIT 1').get(id);
  }
  async request(operation, threadId, submission) {
    try { return await this.run({ operation, codexHome: this.codexHome, threadId, ...submission }); }
    catch { return null; }
  }
  async capable(id) {
    if (!this.enabled) return false;
    const cached = this.probes.get(id);
    if (cached && cached.expires > Date.now()) return cached.result;
    if (this.probes.size >= 128) this.probes.delete(this.probes.keys().next().value);
    const result = this.request('probe', id).then(reply => reply?.state === 'available');
    this.probes.set(id, { result, expires: Date.now() + 30000 });
    return result;
  }
  requireWritable(id, { ownsSending = false } = {}) {
    this.desktop.requireDispatchReady(id, { automatic: true, ownsSending });
    const thread = this.store.thread(id);
    if (thread.sourceExcluded || thread.separator || this.desktop.renamePending?.(id))
      throw new AppError('此会话暂时无法接收排队消息', 409);
  }
  row(requestId) {
    return this.hasLedger && this.store.db.prepare('SELECT * FROM official_queue_items WHERE id=?').get(requestId);
  }
  receipt(row) {
    // A persisted claim with no running local add may have reached Codex before a restart.
    const status = row.status === 'pending' && !this.adding.has(row.id) ? 'unknown' : row.status;
    return { requestId: row.id, text: row.text, status, ...(row.turn_id ? { turnId: row.turn_id } : {}),
      ...(row.open_status ? { openStatus: row.open_status } : {}) };
  }
  async list(id) {
    this.store.thread(id);
    const rows = this.hasLedger ? this.store.db.prepare(`SELECT * FROM official_queue_items WHERE thread_id=?
      ORDER BY created_at DESC,rowid DESC LIMIT 50`).all(id) : [];
    let available = false;
    try {
      this.requireWritable(id);
      available = await this.capable(id);
      if (available) this.requireWritable(id);
    } catch (error) {
      if (error.status !== 409) throw error;
      available = false;
    }
    return { available, ...(available && typeof this.desktop.openThread === 'function' ? { canSendAndOpen:true } : {}),
      items: rows.map(row => this.receipt(row)) };
  }
  update(row, result, fromAdd) {
    let status = 'unknown', turn = null, queueId = null;
    if (result?.state === 'unavailable') this.probes.delete(row.thread_id);
    if (!fromAdd && result?.state === 'accepted' && typeof result.turnId === 'string' && uuid.test(result.turnId) &&
        result.turnId !== row.queue_id) {
      status = 'accepted'; turn = result.turnId;
    } else if (result?.state === 'native_queued' && typeof result.queueId === 'string' && uuid.test(result.queueId) &&
               (!row.queue_id || row.queue_id === result.queueId)) {
      status = 'native_queued'; queueId = result.queueId;
    } else if (fromAdd && result?.state === 'rejected') {
      status = 'rejected';
    }
    // A stale check must not overwrite a newer add receipt, and an accepted echo never regresses.
    this.store.db.prepare(`UPDATE official_queue_items SET status=?,queue_id=COALESCE(queue_id,?),turn_id=?,text_hash=COALESCE(text_hash,?),
      text=CASE WHEN ? THEN '' ELSE text END,revision=revision+1
      WHERE id=? AND status NOT IN ('accepted','rejected') AND (revision=? OR ?)`).run(
      status, queueId, turn, row.text_hash ?? textHash(row.text), Number(terminal(status)), row.id, row.revision, Number(status === 'accepted'));
    const receipt = this.receipt(this.row(row.id));
    // This one response can still reconcile the caller's draft with the original
    // text. Subsequent reads have only the fingerprint and native identities.
    return terminal(receipt.status) ? { ...receipt, text: row.text } : receipt;
  }
  send(id, input) {
    if (!input || input.intent !== 'queue-and-open') throw new AppError('请选择有效的发送方式', 400);
    const { intent, ...message } = input;
    return this.add(id, message, { openAfterQueue:true });
  }
  async add(id, input, { openAfterQueue = false } = {}) {
    this.store.thread(id);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['requestId','text'].includes(key)) ||
        typeof input.requestId !== 'string' || !uuid.test(input.requestId) ||
        typeof input.text !== 'string' || !input.text.isWellFormed() || !input.text.trim() || input.text.length > 16000)
      throw new AppError('排队消息需为 1–16000 字，并带有效请求编号', 400);
    const { requestId, text } = input;
    const hash = textHash(text);
    const existing = () => {
      const row = this.row(requestId);
      if (row && (row.thread_id !== id || (row.text_hash ?? textHash(row.text)) !== hash || row.id !== requestId)) throw conflict();
      return row;
    };
    const row = existing();
    if (row) return this.receipt(row);
    this.requireWritable(id);
    if (openAfterQueue && typeof this.desktop.openThread !== 'function')
      throw new AppError('此 Mac 当前无法打开目标会话，消息尚未提交', 409);
    const capable = await this.capable(id);
    const duringProbe = existing();
    if (duringProbe) return this.receipt(duringProbe);
    if (!capable) throw new AppError('此会话的 Codex 队列当前不可用，消息尚未提交', 409);
    this.requireWritable(id);
    const snapshot = await this.request('baseline', id);
    if (snapshot?.state !== 'available' || !validBaseline(snapshot.baseline)) {
      const claimed = existing();
      if (claimed) return this.receipt(claimed);
      throw new AppError('无法核对当前会话的历史位置，消息尚未提交', 409);
    }
    const db = this.store.db;
    // The claim and cross-transport conflict check share the SQLite writer lock.
    const previous = this.desktop.transaction(() => {
      const prior = existing();
      if (prior) return prior;
      this.requireWritable(id);
      if (db.prepare('SELECT 1 FROM dispatches WHERE id=? COLLATE NOCASE').get(requestId)) throw conflict();
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='original_core_attempts'").get() &&
          db.prepare('SELECT 1 FROM original_core_attempts WHERE id=? COLLATE NOCASE').get(requestId)) throw conflict();
      db.prepare("INSERT INTO official_queue_items(id,thread_id,text,text_hash,baseline,status,open_status,created_at) VALUES(?,?,?,?,?,'pending',?,?)")
        .run(requestId,id,text,hash,JSON.stringify(snapshot.baseline),openAfterQueue ? 'not_attempted' : null,Date.now());
      return null;
    });
    if (previous) return this.receipt(previous);
    this.adding.add(requestId);
    this.desktop.sending.add(id);
    try {
      const claimed = this.row(requestId);
      const result = await this.request('add', id, { requestId, text });
      const receipt = this.update(claimed, result, true);
      if (openAfterQueue && result?.state === 'native_queued' && typeof result.queueId === 'string' &&
          uuid.test(result.queueId) && receipt.status === 'native_queued')
        return await this.openNewlyQueued(claimed, result.queueId);
      return receipt;
    } finally {
      this.adding.delete(requestId);
      this.desktop.sending.delete(id);
    }
  }
  async openNewlyQueued(row, queueId) {
    // Only the request which created the durable queue claim can get here.
    // Record the attempt before calling macOS. A crash must never replay it.
    const db = this.store.db;
    try {
      this.requireWritable(row.thread_id, { ownsSending:true });
    } catch (error) {
      if (error.status !== 404 && error.status !== 409) throw error;
      db.prepare("UPDATE official_queue_items SET open_status='skipped' WHERE id=? AND open_status='not_attempted'").run(row.id);
      return this.receipt(this.row(row.id));
    }
    const attempt = db.prepare("UPDATE official_queue_items SET open_status='unknown' WHERE id=? AND queue_id=? AND open_status='not_attempted' AND status='native_queued'").run(row.id, queueId);
    if (attempt.changes) {
      try {
        await this.desktop.openThread(row.thread_id);
      } catch {
        // The queue receipt is independent of Launch Services. A lost open
        // result leaves manual opening available without repeating the send.
        return this.receipt(this.row(row.id));
      }
      db.prepare("UPDATE official_queue_items SET open_status='requested' WHERE id=? AND open_status='unknown'").run(row.id);
    }
    return this.receipt(this.row(row.id));
  }
  async check(id, requestId) {
    this.store.thread(id);
    const row = this.row(requestId);
    if (!row || row.thread_id !== id) throw new AppError('没有这条 Codex 队列回执', 404);
    if (!this.enabled || terminal(row.status) || this.adding.has(row.id)) return this.receipt(row);
    if (this.checks.has(row.id)) return this.checks.get(row.id);
    let before;
    if (row.baseline != null) {
      try { before = JSON.parse(row.baseline); } catch { return this.update(row, null, false); }
      if (!validBaseline(before)) return this.update(row, null, false);
    }
    const checked = this.request('check', id, { requestId: row.id, text: row.text, ...(before ? { baseline: before } : {}) })
      .then(result => this.update(row, result, false)).finally(() => this.checks.delete(row.id));
    this.checks.set(row.id, checked);
    return checked;
  }
}
