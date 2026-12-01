import { randomUUID } from 'node:crypto';
import { AppError } from './store.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const processEpoch = randomUUID();
const unsettled = status => status === 'pending' || status === 'unknown';

// A withdrawal owns a separate operation UUID. The admission row remains a
// tombstone for the original send, including after a restart or downgrade.
export class NativeWithdrawals {
  constructor(queue) {
    this.queue = queue;
    this.db = queue.store.db;
    this.running = new Set();
    this.confirmedReads = new Map();
    this.db.exec(`CREATE TABLE IF NOT EXISTS official_queue_withdrawals(
      id TEXT PRIMARY KEY COLLATE NOCASE, original_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      expected_revision INTEGER NOT NULL, status TEXT NOT NULL, code TEXT, turn_id TEXT,
      native_delete_queue_id TEXT,
      UNIQUE(original_id,expected_revision));
      CREATE TABLE IF NOT EXISTS official_queue_readers(
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, original_id TEXT NOT NULL, pid INTEGER NOT NULL, process_epoch TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS official_queue_reader_target ON official_queue_readers(thread_id,original_id);
      CREATE INDEX IF NOT EXISTS official_queue_withdrawal_target ON official_queue_withdrawals(thread_id,original_id,expected_revision DESC);`);
    if (!this.db.prepare('PRAGMA table_info(official_queue_withdrawals)').all().some(c=>c.name==='native_delete_queue_id')) {
      this.db.exec('ALTER TABLE official_queue_withdrawals ADD COLUMN native_delete_queue_id TEXT');
      this.db.exec(`UPDATE official_queue_withdrawals SET native_delete_queue_id=(SELECT queue_id FROM official_queue_items
        WHERE id=official_queue_withdrawals.original_id AND thread_id=official_queue_withdrawals.thread_id)
        WHERE status='withdrawn'`);
    }
    if (queue.desktop.attachments) queue.desktop.attachments.withdrawalGuard = (file,nextRequest) => this.fileHeld(file,nextRequest);
  }
  latest(row) {
    return this.db.prepare('SELECT * FROM official_queue_withdrawals WHERE thread_id=? AND original_id=? ORDER BY expected_revision DESC LIMIT 1').get(row.thread_id,row.id);
  }
  receipt(op) {
    return { operationId:op.id, originalRequestId:op.original_id, expectedRevision:op.expected_revision,
      status:op.status === 'pending' && !this.running.has(op.id) ? 'unknown' : op.status,
      ...(op.native_delete_queue_id && op.status !== 'withdrawn' ? {nativeDeleteConfirmed:true} : {}),
      ...(op.code ? {code:op.code} : {}), ...(op.turn_id ? {turnId:op.turn_id} : {}) };
  }
  fields(row, capable) {
    const last = this.latest(row);
    if (last?.native_delete_queue_id && row.status === 'accepted')
      return {withdrawal:{...this.receipt(last),status:'unknown',code:'conflicting_native_receipt',turnId:row.turn_id,nativeDeleteConfirmed:true}};
    const eligible = capable && row.status === 'native_queued' && !!row.baseline && uuid.test(row.queue_id) &&
      (!last || !unsettled(last.status) && last.status !== 'withdrawn');
    return { ...(eligible ? {withdrawRevision:(last?.expected_revision ?? -1)+1} : {}), ...(last ? {withdrawal:this.receipt(last)} : {}) };
  }
  find(thread, original, id) {
    this.queue.store.thread(thread);
    const op = this.db.prepare('SELECT * FROM official_queue_withdrawals WHERE id=? AND original_id=? AND thread_id=?').get(id,original,thread);
    if (!op || op.id !== id) throw new AppError('没有这条撤回回执',404);
    return op;
  }
  peek(thread, original, id) { return this.receipt(this.find(thread, original, id)); }
  finish(op, status, code = null, turn = null) {
    this.db.prepare(`UPDATE official_queue_withdrawals SET status=?,code=?,turn_id=? WHERE id=?
      AND status IN ('pending','unknown','not_removed') AND (native_delete_queue_id IS NULL OR ? IS NOT NULL)`)
      .run(status,code,turn,op.id,op.native_delete_queue_id ?? null);
    return this.peek(op.thread_id,op.original_id,op.id);
  }
  async read(thread, original, id) {
    const op = this.find(thread,original,id);
    if (op.native_delete_queue_id) {
      const native = this.queue.row(original);
      if (native?.status === 'accepted' && (op.code !== 'conflicting_native_receipt' || op.turn_id !== native.turn_id))
        return this.queue.desktop.transaction(()=>this.recordConflict(op,native));
      if (op.code === 'native_receipt_in_flight') return this.reconcileConfirmed(op);
      return this.receipt(op);
    }
    if ((!unsettled(op.status) && !(op.status === 'not_removed' && !op.turn_id)) || this.running.has(id)) return this.receipt(op);
    const accepted = await this.queue.check(thread,original);
    // Another process may have received the delete acknowledgement during this read.
    const newest = this.find(thread,original,id);
    if (newest.native_delete_queue_id) return this.receipt(newest);
    if (accepted.status === 'accepted' && uuid.test(accepted.turnId))
      return this.finish(op,'not_removed','already_consumed',accepted.turnId);
    return this.receipt(newest);
  }
  beginRead(row) {
    return this.queue.desktop.transaction(() => {
      const current = this.queue.row(row.id);
      if (!current || ['accepted','rejected'].includes(current.status) || this.latest(current)?.native_delete_queue_id) return null;
      const id = randomUUID();
      this.db.prepare('INSERT INTO official_queue_readers VALUES(?,?,?,?,?)').run(id,row.thread_id,row.id,process.pid,processEpoch);
      return id;
    });
  }
  endRead(row, reader) {
    this.db.prepare('DELETE FROM official_queue_readers WHERE id=?').run(reader);
    const last = this.latest(row);
    if (last?.code === 'native_receipt_in_flight') void this.reconcileConfirmed(last).catch(() => {});
  }
  hasReaders(op, retireDead = false) {
    const readers = this.db.prepare('SELECT id,pid,process_epoch FROM official_queue_readers WHERE original_id=? AND thread_id=?').all(op.original_id,op.thread_id);
    if (!retireDead) return readers.length > 0;
    let live = false;
    for (const reader of readers) {
      let gone = reader.pid === process.pid && reader.process_epoch !== processEpoch;
      if (!gone && reader.pid !== process.pid) {
        try { process.kill(reader.pid,0); } catch (error) { gone = error.code === 'ESRCH'; }
      }
      if (gone) this.db.prepare('DELETE FROM official_queue_readers WHERE id=?').run(reader.id);
      else live = true;
    }
    return live;
  }
  reconcileConfirmed(op) {
    const current = this.confirmedReads.get(op.id);
    if (current) return current;
    const next = this.checkConfirmed(op).finally(()=>this.confirmedReads.delete(op.id));
    this.confirmedReads.set(op.id,next);
    return next;
  }
  async checkConfirmed(op) {
    const row = this.queue.row(op.original_id);
    if (!row || !this.queue.enabled || this.hasReaders(op,true)) return this.receipt(op);
    if (row.status === 'accepted') return this.queue.desktop.transaction(() => this.recordConflict(op,row));
    const input = this.queue.verificationInput(row);
    if (!input?.baseline) return this.receipt(op);
    // A dead/retired reader alone proves nothing about consumption. A recorded
    // delete:true AND a new complete baseline-scoped native read are required.
    const observed = await this.queue.request('withdraw-check',op.thread_id,{...input,queueId:op.native_delete_queue_id});
    if (observed?.state === 'accepted') this.queue.update(row,observed,false);
    return this.queue.desktop.transaction(() => {
      const saved = this.find(op.thread_id,op.original_id,op.id), current = this.queue.row(op.original_id);
      if (current.status === 'accepted') return this.recordConflict(saved,current);
      if (saved.code === 'native_receipt_in_flight' && !this.hasReaders(saved) &&
          observed?.state === 'absent' && observed.requestId === current.id && observed.queueId === saved.native_delete_queue_id)
        return this.releaseConfirmed(saved,current);
      return this.receipt(saved);
    });
  }
  fileHeld(file, nextRequest) {
    // A stale composer may still contain this file. Neither a conflicting delete
    // nor an outstanding cross-process read allows it to start a different send.
    return !!this.db.prepare(`SELECT 1 FROM attachment_links l JOIN official_queue_withdrawals w ON w.original_id=l.request_id
      WHERE l.attachment_id=? AND w.thread_id=? AND w.status IN ('pending','unknown')
      AND w.original_id<>? AND NOT EXISTS(SELECT 1 FROM attachment_links WHERE attachment_id=l.attachment_id AND request_id=?) LIMIT 1`)
      .get(file.id,file.threadId,nextRequest ?? '',nextRequest ?? '');
  }
  recordConflict(op, row) {
    // Keep both the true delete acknowledgement and the accepted item/turn.
    // Restore only this original's links; never steal another request's claim.
    this.db.prepare("UPDATE official_queue_withdrawals SET status='unknown',code='conflicting_native_receipt',turn_id=? WHERE id=? AND native_delete_queue_id IS NOT NULL").run(row.turn_id,op.id);
    if (row.attachment_ids) {
      const restore = this.db.prepare('INSERT OR IGNORE INTO attachment_links(attachment_id,request_id) SELECT id,? FROM attachments WHERE id=? AND thread_id=?');
      const reservation = this.db.prepare("SELECT 1 FROM attachment_upload_messages WHERE request_id=? AND thread_id=? AND native_delivery='queue-and-open'").get(row.id,row.thread_id);
      const claim = this.db.prepare('INSERT OR IGNORE INTO attachment_upload_claims(attachment_id,request_id,thread_id) SELECT id,?,? FROM attachments WHERE id=? AND thread_id=?');
      for (const id of JSON.parse(row.attachment_ids)) {
        restore.run(row.id,id,row.thread_id);
        if (reservation) claim.run(row.id,row.thread_id,id,row.thread_id);
      }
      this.db.prepare("UPDATE dispatches SET status='accepted',turn_id=? WHERE id=? AND thread_id=? AND code='official_queue_owned'").run(row.turn_id,row.id,row.thread_id);
    }
    return this.peek(op.thread_id,op.original_id,op.id);
  }
  reserve(thread, original, input) {
    this.queue.store.thread(thread);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['operationId','expectedRevision'].includes(k)) ||
        typeof input.operationId !== 'string' || !uuid.test(input.operationId) || input.operationId.toLowerCase() === original.toLowerCase() ||
        !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new AppError('撤回参数无效',400);
    const { operationId:id, expectedRevision:revision } = input;
    const row = this.queue.row(original);
    if (!row || row.id !== original || row.thread_id !== thread) throw new AppError('没有本机提交的这条原消息',404);
    const previous = this.queue.desktop.transaction(() => {
      const prior = this.db.prepare('SELECT * FROM official_queue_withdrawals WHERE id=?').get(id);
      if (prior) {
        if (prior.id !== id || prior.original_id !== original || prior.thread_id !== thread || prior.expected_revision !== revision)
          throw new AppError('撤回编号已用于另一笔操作',409);
        return prior;
      }
      const last = this.latest(row);
      if ((last?.expected_revision ?? -1)+1 !== revision || last && (unsettled(last.status) || last.status === 'withdrawn'))
        throw new AppError('原消息已有撤回操作，请核对原记录',409);
      this.db.prepare("INSERT INTO official_queue_withdrawals(id,original_id,thread_id,expected_revision,status) VALUES(?,?,?,?,'pending')").run(id,original,thread,revision);
      return null;
    });
    return { operation:previous ?? this.find(thread,original,id), created:!previous };
  }

  confirmRemoval(op, queueId) {
    return this.queue.desktop.transaction(() => {
      this.db.prepare('UPDATE official_queue_withdrawals SET native_delete_queue_id=? WHERE id=?').run(queueId,op.id);
      const saved = this.find(op.thread_id,op.original_id,op.id), row = this.queue.row(op.original_id);
      if (row.status === 'accepted') return this.recordConflict(saved,row);
      if (row.queue_id !== queueId) return this.finish(saved,'unknown','conflicting_native_receipt');
      if (this.hasReaders(saved)) return this.finish(saved,'unknown','native_receipt_in_flight');
      return this.releaseConfirmed(saved,row);
    });
  }
  releaseConfirmed(op,row) {
    const {original_id:original, thread_id:thread} = op;
    this.db.prepare("UPDATE official_queue_items SET status='native_queued',revision=revision+1 WHERE id=? AND thread_id=?").run(original,thread);
    if (row.attachment_ids) {
      this.queue.desktop.attachments.release(original);
      this.db.prepare('DELETE FROM attachment_upload_claims WHERE request_id=? AND thread_id=?').run(original,thread);
      this.db.prepare("UPDATE dispatches SET status='cancelled' WHERE id=? AND thread_id=? AND code='official_queue_owned' AND status='unknown'").run(original,thread);
    }
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='push_native_submissions'").get())
      this.db.prepare('DELETE FROM push_native_submissions WHERE request_id=? AND thread_id=?').run(original,thread);
    return this.finish(op,'withdrawn');
  }
  async start(thread, original, input) {
    const {operation:op, created} = this.reserve(thread, original, input);
    if (!created) return this.receipt(op);
    const id = op.id;
    this.running.add(id);
    let claimed = false, crossed = false;
    try {
      if (!await this.queue.capable(thread) || !this.queue.supportsWithdrawal(thread)) return this.finish(op,'not_dispatched','unsupported');
      // Drain a local read already in flight before checking source ownership.
      if (this.queue.checks.has(original)) await this.queue.checks.get(original);
      this.queue.requireWritable(thread);
      const current = this.queue.row(original);
      if (current.status === 'accepted') return this.finish(op,'not_removed','already_consumed',current.turn_id);
      if (current.status !== 'native_queued' || !uuid.test(current.queue_id)) return this.finish(op,'not_dispatched','queue_unverified');
      const payload = this.queue.verificationInput(current);
      if (!payload?.baseline) return this.finish(op,'not_dispatched','queue_unverified');
      this.queue.desktop.sending.add(thread); claimed = true;
      crossed = true;
      const answer = await this.queue.request('withdraw',thread,{...payload,queueId:current.queue_id});
      if (answer?.state === 'accepted') {
        const originalReceipt = this.queue.update(current,answer,false);
        return originalReceipt.status === 'accepted' ? this.finish(op,'not_removed','already_consumed',originalReceipt.turnId) : this.finish(op,'unknown','receipt_mismatch');
      }
      if (answer?.state === 'not_dispatched' && ['unsupported','queue_unverified'].includes(answer.code)) {
        if (answer.code === 'queue_unverified') this.queue.update(current,null,false);
        return this.finish(op,'not_dispatched',answer.code);
      }
      if (answer?.state === 'not_removed' && answer.code === 'not_found') {
        const outcome = await this.queue.check(thread,original);
        return outcome.status === 'accepted' ? this.finish(op,'not_removed','already_consumed',outcome.turnId) : this.finish(op,'not_removed','not_found');
      }
      if (answer?.state !== 'withdrawn' || answer.requestId !== original || answer.queueId !== current.queue_id)
        return this.finish(op,'unknown','withdrawal_unconfirmed');
      return this.confirmRemoval(op,current.queue_id);
    } catch {
      return this.finish(op,crossed ? 'unknown' : 'not_dispatched',crossed ? 'withdrawal_unconfirmed' : 'queue_unavailable');
    } finally {
      this.running.delete(id);
      if (claimed) this.queue.desktop.sending.delete(thread);
    }
  }
}
