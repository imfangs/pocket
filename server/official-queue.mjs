import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readBridgeConfig } from './bridge-config.mjs';
import { createOfficialQueueRunner } from './official-queue-worker.mjs';
import { AppError } from './store.mjs';
import { NativeWithdrawals } from './native-withdrawals.mjs';
import { MAX_ATTACHMENT_BYTES, messageFingerprint } from './attachments.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const helperPath = fileURLToPath(new URL('../bin/official-queue.py', import.meta.url));
const terminal = status => status === 'accepted' || status === 'rejected';
const textHash = text => createHash('sha256').update(text).digest('hex');
const conflict = () => new AppError('此请求编号已用于另一笔提交', 409);
const unavailableFile = (message, status = 409) => Object.assign(new AppError(message,status), {dispatchCode:'attachment_unavailable'});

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

function createDefaultOfficialQueueRunner() {
  return createOfficialQueueRunner({
    command: () => readBridgeConfig().python,
    scriptPath: helperPath,
    timeoutMs: 20000,
    idleMs: 45000,
  });
}

/** Explicit submission to Codex's queued-input API, separate from Pocket's automatic outbox. */
export class OfficialQueue {
  constructor(store, desktop, codexHome, { enabled = process.env.NAVIGATOR_OFFICIAL_QUEUE === '1', run } = {}) {
    const runner = run ?? createDefaultOfficialQueueRunner();
    Object.assign(this, { store, desktop, codexHome, enabled, run: runner, ownedRunner: run ? null : runner });
    this.probes = new Map();
    this.withdrawSupport = { supported:false, nextProbe:0 };
    this.checks = new Map();
    this.adding = new Set();
    const db = store.db;
    this.hasLedger = enabled || !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='official_queue_items'").get();
    if (!this.hasLedger) return;
    db.exec(`CREATE TABLE IF NOT EXISTS official_queue_items(
      id TEXT PRIMARY KEY COLLATE NOCASE, thread_id TEXT NOT NULL, text TEXT NOT NULL, text_hash TEXT, attachment_ids TEXT, baseline TEXT,
      status TEXT NOT NULL, queue_id TEXT, turn_id TEXT, open_status TEXT, revision INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS official_queue_threads ON official_queue_items(thread_id,created_at DESC);
      CREATE TRIGGER IF NOT EXISTS official_queue_guard_legacy BEFORE INSERT ON dispatches
      WHEN EXISTS(SELECT 1 FROM official_queue_items WHERE id=NEW.id)
      BEGIN SELECT RAISE(ABORT,'official_queue_id_reserved'); END;`);
    desktop.transaction(() => {
      const columns = new Set(db.prepare('PRAGMA table_info(official_queue_items)').all().map(col => col.name));
      if (!columns.has('text_hash')) db.exec('ALTER TABLE official_queue_items ADD COLUMN text_hash TEXT');
      if (!columns.has('attachment_ids')) db.exec('ALTER TABLE official_queue_items ADD COLUMN attachment_ids TEXT');
      if (!columns.has('baseline')) db.exec('ALTER TABLE official_queue_items ADD COLUMN baseline TEXT');
      if (!columns.has('open_status')) db.exec('ALTER TABLE official_queue_items ADD COLUMN open_status TEXT');
      const migrate = db.prepare(`UPDATE official_queue_items SET text_hash=?,
        text=CASE WHEN status IN ('accepted','rejected') THEN '' ELSE text END WHERE id=?`);
      for (const row of db.prepare('SELECT id,text FROM official_queue_items WHERE text_hash IS NULL').all()) {
        migrate.run(textHash(row.text), row.id);
      }
    });
    this.withdrawals = new NativeWithdrawals(this);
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
    // The delete schema belongs to the installed signed binary, not to each
    // thread. Recheck it on actual withdrawal regardless of this UI cache.
    const inspectWithdrawal = Date.now() >= this.withdrawSupport.nextProbe;
    if (inspectWithdrawal) this.withdrawSupport.nextProbe = Date.now()+30000;
    const entry = { result: null, expires: Date.now() + 30000 };
    entry.result = this.request('probe', id, inspectWithdrawal ? {inspectWithdrawal:true} : {}).then(reply => {
      if (inspectWithdrawal) {
        this.withdrawSupport.supported = reply?.state === 'available' && reply.canWithdrawOwnQueued === true;
        this.withdrawSupport.nextProbe = Date.now() + (reply?.state === 'available' ? 300000 : 0);
      }
      const ok = reply?.state === 'available';
      if (ok && this.probes.get(id) === entry) entry.expires = Date.now() + 120000;
      return ok;
    });
    this.probes.set(id, entry);
    return entry.result;
  }
  close() {
    this.ownedRunner?.close?.();
  }
  supportsWithdrawal(id) {
    return this.enabled && this.probes.get(id)?.expires > Date.now() && this.withdrawSupport.supported;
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
    return { requestId: row.id, text: row.text, status, ...this.withdrawals.fields(row,this.supportsWithdrawal(row.thread_id)), ...(row.turn_id ? { turnId: row.turn_id } : {}),
      ...(row.open_status ? { openStatus: row.open_status } : {}),
      ...(row.attachment_ids ? { attachmentIds:JSON.parse(row.attachment_ids) } : {}) };
  }
  async list(id) {
    this.store.thread(id);
    let available = false;
    try {
      this.requireWritable(id);
      available = await this.capable(id);
      if (available) this.requireWritable(id);
    } catch (error) {
      if (error.status !== 409) throw error;
      available = false;
    }
    const rows = this.hasLedger ? this.store.db.prepare(`SELECT * FROM official_queue_items WHERE thread_id=?
      ORDER BY created_at DESC,rowid DESC LIMIT 50`).all(id) : [];
    return { available, ...(available && this.supportsWithdrawal(id) ? {canWithdrawOwnQueued:true} : {}), ...(available && typeof this.desktop.openThread === 'function' ? { canSendAndOpen:true, canSendAttachments:true, maxNativeImageBytes:MAX_ATTACHMENT_BYTES,
      ...(this.desktop.officialQueue === this ? { canReserveNativeAttachments:true } : {}) } : {}),
      items: rows.map(row => this.receipt(row)) };
  }
  update(row, result, fromAdd, inspectQueue = false) {
    let observedAbsent = false;
    let status = 'unknown', turn = null, queueId = null;
    if (result?.state === 'unavailable') this.probes.delete(row.thread_id);
    if (!fromAdd && result?.state === 'accepted' && typeof result.turnId === 'string' && uuid.test(result.turnId) &&
        result.turnId !== row.queue_id && (!row.attachment_ids || typeof result.itemId === 'string' && result.itemId.length > 0 && result.itemId.length <= 512)) {
      status = 'accepted'; turn = result.turnId;
    } else if (result?.state === 'native_queued' && typeof result.queueId === 'string' && uuid.test(result.queueId) &&
               (!row.queue_id || row.queue_id === result.queueId)) {
      status = 'native_queued'; queueId = result.queueId;
    } else if (fromAdd && result?.state === 'rejected') {
      status = 'rejected';
    }
    // A stale check must not overwrite a newer add receipt, and an accepted echo never regresses.
    this.desktop.transaction(() => {
      const withdrawal = this.withdrawals.latest(row);
      if (withdrawal?.native_delete_queue_id && status !== 'accepted') return;
      const changed = this.store.db.prepare(`UPDATE official_queue_items SET status=?,queue_id=COALESCE(queue_id,?),turn_id=?,text_hash=COALESCE(text_hash,?),
        text=CASE WHEN ? THEN '' ELSE text END,revision=revision+1
        WHERE id=? AND status NOT IN ('accepted','rejected') AND (revision=? OR ?)`).run(
        status, queueId, turn, row.text_hash ?? textHash(row.text), Number(terminal(status)), row.id, row.revision, Number(status === 'accepted'));
      if (!changed.changes) return;
      observedAbsent = inspectQueue && !withdrawal && result?.state === 'absent' &&
        result.threadId === row.thread_id && result.requestId === row.id && result.queueId === row.queue_id;
      // Register the new enqueue in the same commit, before the desktop opener.
      // Receipt checks and old queued requests must not create a new watch.
      if (fromAdd && status === 'native_queued') this.onQueued?.(row.thread_id, row.id, row.created_at);
      if (status === 'accepted' && withdrawal?.native_delete_queue_id)
        this.withdrawals.recordConflict(withdrawal,this.row(row.id));
      if (!row.attachment_ids) return;
      if (terminal(status))
        this.store.db.prepare("UPDATE dispatches SET status=?,turn_id=? WHERE id=? AND thread_id=? AND code='official_queue_owned' AND status='unknown'")
          .run(status, turn, row.id, row.thread_id);
      if (status === 'accepted')
        this.store.db.prepare("UPDATE attachment_dispatches SET text='',message_id=? WHERE request_id=? AND thread_id=?")
          .run(result.itemId, row.id, row.thread_id);
      if (status === 'rejected') {
        this.desktop.attachments.release(row.id);
        // Upload succeeded but Codex definitively refused the submission. The
        // upload remains a draft; the terminal receipt still owns its UUID.
        this.store.db.prepare('DELETE FROM attachment_upload_claims WHERE request_id=? AND thread_id=?').run(row.id,row.thread_id);
        this.desktop.attachments.updateText(row.id, '');
      }
    });
    const receipt = this.receipt(this.row(row.id));
    if (observedAbsent && receipt.status === 'unknown')
      return { ...receipt, queueObservation:{state:'absent_without_echo', threadId:row.thread_id, requestId:row.id} };
    // This one response can still reconcile the caller's draft with the original
    // text. Subsequent reads have only the fingerprint and native identities.
    return terminal(receipt.status) ? { ...receipt, text: row.text } : receipt;
  }
  send(id, input) {
    if (!input || input.intent !== 'queue-and-open') throw new AppError('请选择有效的发送方式', 400);
    const { intent, ...message } = input;
    return this.add(id, message, { openAfterQueue:true });
  }
  reserved(id, requestId) {
    return this.store.db.prepare(`SELECT o.text,o.revision,d.text_hash FROM attachment_upload_messages m
      JOIN dispatches d ON d.id=m.request_id AND d.thread_id=m.thread_id
      JOIN outgoing_messages o ON o.id=d.id AND o.thread_id=d.thread_id
      WHERE m.request_id=? AND m.thread_id=? AND m.native_delivery='queue-and-open' AND m.status='ready' AND d.status='queued'`).get(requestId,id);
  }
  async sendReserved(id, requestId, expectedRevision, mayClaim = () => true) {
    const claimed = this.row(requestId);
    if (claimed) {
      const shell = this.store.db.prepare("SELECT 1 FROM dispatches WHERE id=? AND thread_id=? AND code='official_queue_owned'").get(requestId,id);
      if (!shell || claimed.thread_id !== id) throw conflict();
      return this.receipt(claimed);
    }
    const shell = this.reserved(id, requestId);
    if (!shell || shell.revision !== expectedRevision) throw new AppError('待发附件消息已变化，请重新核对',409);
    const attachments = this.desktop.attachments.forDispatch(id,requestId).map(file => file.id);
    if (!attachments.length) throw unavailableFile('已就绪消息的附件快照缺失，请核对或取消');
    return this.add(id, { requestId, text:shell.text, attachments }, { openAfterQueue:true, expectedRevision, mayClaim });
  }
  async add(id, input, { openAfterQueue = false, expectedRevision, mayClaim } = {}) {
    this.store.thread(id);
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['requestId','text'].includes(key) && !(openAfterQueue && key === 'attachments')) ||
        typeof input.requestId !== 'string' || !uuid.test(input.requestId) ||
        typeof input.text !== 'string' || !input.text.isWellFormed() || input.text.length > 16000)
      throw new AppError('消息需带有效的请求编号，文字最多 16000 字', 400);
    const { requestId, text, attachments:ids = [] } = input;
    const files = this.desktop.attachments;
    files.validateIds(ids);
    if (!text.trim() && !ids.length) throw new AppError('请输入文字或选择已上传的附件', 400);
    const existing = () => {
      const row = this.row(requestId);
      if (!row) return null;
      if (expectedRevision === undefined && this.store.db.prepare("SELECT 1 FROM dispatches WHERE id=? AND code='official_queue_owned'").get(requestId))
        throw conflict();
      if (row.thread_id !== id || row.id !== requestId || (row.attachment_ids ?? '[]') !== JSON.stringify(ids)) throw conflict();
      const snapshot = ids.length ? files.forDispatch(id,requestId) : [];
      if (snapshot.length !== ids.length || (row.text_hash ?? textHash(row.text)) !== messageFingerprint(text,snapshot))
        throw conflict();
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
    if (snapshot?.state === 'unavailable') this.probes.delete(id);
    if (snapshot?.state !== 'available' || !validBaseline(snapshot.baseline)) {
      const claimed = existing();
      if (claimed) return this.receipt(claimed);
      throw new AppError('无法核对当前会话的历史位置，消息尚未提交', 409);
    }
    const uploaded = ids.length ? files.resolve(id,ids,requestId) : [];
    if (uploaded.some((file,index) => file.id !== ids[index] || file.threadId !== id))
      throw unavailableFile('附件身份与原上传不符',403);
    if (uploaded.filter(file => file.kind === 'image').reduce((total,file) => total + file.size, 0) > MAX_ATTACHMENT_BYTES)
      throw new AppError('一次 Codex 队列发送的图片合计最多 20 MiB',413);
    let prepared;
    try {
      prepared = await files.prepare(uploaded, { verifyOriginal:true });
    } catch (error) {
      if (expectedRevision !== undefined && error instanceof AppError &&
          ([403,409,415].includes(error.status) || error.status === 404 && ['ENOENT','ENOTDIR','ELOOP'].includes(error.cause?.code)))
        throw unavailableFile(error.message,error.status);
      throw error;
    }
    const hash = messageFingerprint(text,uploaded);
    const db = this.store.db;
    // The claim and cross-transport conflict check share the SQLite writer lock.
    const previous = this.desktop.transaction(() => {
      const prior = existing();
      if (prior) return prior;
      this.requireWritable(id);
      if (expectedRevision === undefined) {
        if (db.prepare('SELECT 1 FROM dispatches WHERE id=? COLLATE NOCASE').get(requestId)) throw conflict();
      } else {
        if (!mayClaim?.()) throw new AppError('待发队列已暂停或变更，消息尚未提交',409);
        const shell = this.reserved(id, requestId);
        if (!shell || shell.revision !== expectedRevision || shell.text !== text || shell.text_hash !== hash)
          throw new AppError('待发附件已更新、取消或正在处理，请核对状态',409);
        db.prepare("UPDATE dispatches SET status='unknown',code='official_queue_owned' WHERE id=? AND thread_id=?").run(requestId,id);
        db.prepare('DELETE FROM outgoing_messages WHERE id=? AND thread_id=?').run(requestId,id);
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='original_core_attempts'").get() &&
          db.prepare('SELECT 1 FROM original_core_attempts WHERE id=? COLLATE NOCASE').get(requestId)) throw conflict();
      for (const file of uploaded) {
        if (files.uploads.has(file.id)) throw new AppError('附件尚在上传，请稍后核对',409);
        let fresh;
        try { fresh = files.row(id,file.id); } catch (error) {
          if (expectedRevision !== undefined && error.status === 404) throw unavailableFile('已登记的附件不存在',404);
          throw error;
        }
        if (['sha256','size','name','kind','mime','path','sourcePath','sourceSha256','sourceSize'].some(key => fresh[key] !== file[key]))
          throw unavailableFile('附件已经变化，请重新核对');
      }
      if (uploaded.length && expectedRevision === undefined) files.bind(id,requestId,'',uploaded);
      db.prepare("INSERT INTO official_queue_items(id,thread_id,text,text_hash,attachment_ids,baseline,status,open_status,created_at) VALUES(?,?,?,?,?,?,'pending',?,?)")
        .run(requestId,id,text,hash,ids.length ? JSON.stringify(ids) : null,JSON.stringify(snapshot.baseline),openAfterQueue ? 'not_attempted' : null,Date.now());
      return null;
    });
    if (previous) return this.receipt(previous);
    this.adding.add(requestId);
    this.desktop.sending.add(id);
    try {
      const claimed = this.row(requestId);
      const result = await this.request('add', id, { requestId, text, ...(prepared.length ? {attachments:prepared} : {}) });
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
  verificationInput(row) {
    let before;
    if (row.baseline != null) {
      try { before = JSON.parse(row.baseline); } catch { return null; }
      if (!validBaseline(before)) return null;
    }
    const files = row.attachment_ids ? this.desktop.attachments.forDispatch(row.thread_id, row.id) : [];
    if (row.attachment_ids && JSON.stringify(files.map(file => file.id)) !== row.attachment_ids)
      return null;
    return { requestId:row.id, text:row.text,
      ...(files.length ? {attachments:files.map(({id,name,path,mime,kind,sha256,size})=>({id,name,path,mime,kind,sha256,size}))} : {}),
      ...(before ? {baseline:before} : {}) };
  }
  async waitForChecks(requestId) {
    const reads = this.checks.get(requestId);
    if (reads) await Promise.all(reads.values());
  }
  async check(id, requestId, { deep = false } = {}) {
    this.store.thread(id);
    const row = this.row(requestId);
    if (!row || row.thread_id !== id) throw new AppError('没有这条 Codex 队列回执', 404);
    if (!this.enabled || terminal(row.status) || this.adding.has(row.id)) return this.receipt(row);
    // A background poll can share a deeper read. Give a manual check its own
    // deadline if another client is already reading only the recent window.
    const reads = this.checks.get(row.id) ?? new Map();
    const existing = reads.get(true) ?? reads.get(deep);
    if (existing) {
      const receipt = await existing;
      if (deep || !receipt.queueObservation) return receipt;
      const {queueObservation, ...passiveReceipt} = receipt;
      return passiveReceipt;
    }
    if (this.withdrawals.latest(row)?.status === 'withdrawn') return this.receipt(row);
    const input = this.verificationInput(row);
    if (!input) return this.update(row, null, false);
    const reader = this.withdrawals.beginRead(row);
    if (!reader) return this.receipt(this.row(requestId));
    if (deep) input.historyDepth = 'deep';
    if (deep && uuid.test(row.queue_id) && !input.attachments && input.baseline?.anchors.length && !this.withdrawals.latest(row))
      input.queueId = row.queue_id;
    const checked = this.request('check', id, input).then(result => this.update(row, result, false, !!input.queueId)).finally(() => {
      reads.delete(deep);
      if (!reads.size) this.checks.delete(row.id);
      this.withdrawals.endRead(row,reader);
    });
    reads.set(deep, checked);
    this.checks.set(row.id, reads);
    return checked;
  }
}
