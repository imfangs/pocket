import webpush from 'web-push';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, ECDH } from 'node:crypto';
import { AppError } from './store.mjs';
import { RECORDED_TERMINALS } from './recorded-turn.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const DAY = 86400000;
const DELIVERY_LIFETIME = 10 * 60000;
const watchQuery = `SELECT w.*,r.recorded FROM push_watches w
  LEFT JOIN push_recorded_watches r ON r.thread_id=w.thread_id`;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const final = status => status === 'completed' || status === 'failed';
const ended = status => final(status) || status === 'interrupted';
const scoped = (id, history) => history && (history.threadId == null || history.threadId === id);
function nativeRecord(id, history, now, r = history.recordedTurn) {
  if (!scoped(id, history) || history.source !== 'rollout' || !r || !uuid(r.turnId) ||
      (r.threadId != null && r.threadId !== id) || !['started','activity','completed','failed','interrupted'].includes(r.status) ||
      !Number.isSafeInteger(r.at) || r.at <= 0 || r.at > now ||
      (r.startedAt != null && (!Number.isSafeInteger(r.startedAt) || r.startedAt <= 0 || r.startedAt > r.at))) return null;
  return { turnId: r.turnId, status: r.status, at: r.at, ...(r.startedAt != null ? { startedAt:r.startedAt } : {}) };
}
function advances(previous, next) {
  if (!previous) return true;
  if (next.at < previous.at || (next.turnId !== previous.turnId && next.at === previous.at)) return false;
  if (next.turnId === previous.turnId && ended(previous.status))
    return next.at > previous.at && (!ended(next.status) || next.startedAt > previous.at);
  if (next.turnId === previous.turnId && previous.status === 'activity' && next.status === 'started' &&
      next.at <= previous.at) return false;
  return next.at > previous.at || next.status !== previous.status;
}
// Whole turns may finish between two polls. Keep only recent, validated terminal
// metadata while an actual submitted UUID still needs its native turn receipt.
function recentTerminals(id, history, now, firstSubmissionAt) {
  const floor = Math.max(firstSubmissionAt, now - DELIVERY_LIFETIME);
  const turns = new Map();
  const fromFile = history[RECORDED_TERMINALS];
  // A new verified projection can withdraw a terminal after the same UUID
  // resumes. Never union an old snapshot into that projection.
  const source = Array.isArray(fromFile) ? fromFile.slice(-16) : history.recordedTurn ? [history.recordedTurn] : [];
  for (const raw of source) {
    const record = nativeRecord(id, history, now, raw);
    if (!record || !ended(record.status) || record.at < floor) continue;
    const prior = turns.get(record.turnId);
    if (prior && prior.status !== record.status) {
      turns.set(record.turnId, { ...record, status:'conflict' });
    } else {
      turns.set(record.turnId, record);
    }
  }
  return [...turns.values()].sort((a,b) => a.at - b.at).slice(-16);
}
const labels = { completed: '任务已完成', failed: '任务执行失败', attention: '任务需要你处理' };
export function notificationTitle(value) {
  const title = typeof value === 'string' ? value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim() : '';
  return title ? Array.from(title).slice(0, 120).join('') : 'Pocket';
}
export function validateSubscription(value) {
  try {
    const url = new URL(value.endpoint);
    const allowed = url.hostname === 'web.push.apple.com' || url.hostname.endsWith('.push.apple.com') ||
      ['fcm.googleapis.com', 'updates.push.services.mozilla.com'].includes(url.hostname);
    if (!allowed || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || value.endpoint.length > 2048) throw Error();
    const keys = value.keys;
    if (!keys || !/^[A-Za-z0-9_-]+$/.test(keys.p256dh) || !/^[A-Za-z0-9_-]+$/.test(keys.auth)) throw Error();
    const publicKey = Buffer.from(keys.p256dh, 'base64url');
    if (publicKey.length !== 65 || publicKey[0] !== 4 || Buffer.from(keys.auth, 'base64url').length !== 16) throw Error();
    ECDH.convertKey(publicKey, 'prime256v1');
    return { endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } };
  } catch { throw new AppError('通知订阅无效', 400); }
}
function stateOf(history) {
  if (history.source !== 'desktop') return null;
  return { turn: history.latestTurnId || null, status: history.latestTurnStatus || history.runtime,
    requests: [...(history.pendingRequests || []).map(r => r.key), ...(history.asyncQuestions || []).map(q => q.key)].sort(),
    active: history.runtime === 'active' };
}
export class Notifications {
  constructor(store, desktop, { send = webpush.sendNotification.bind(webpush), now = Date.now, subject = process.env.NAVIGATOR_PUSH_SUBJECT || 'https://pocket.invalid', machineId = 'local' } = {}) {
    if (typeof machineId !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(machineId)) throw new Error('Invalid Pocket machine ID');
    Object.assign(this, { store, desktop, send, now, subject, machineId, stopped: false });
    const path = join(store.directory, 'web-push-keys.json');
    try { this.keys = JSON.parse(readFileSync(path, 'utf8')); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      this.keys = webpush.generateVAPIDKeys();
      writeFileSync(path, JSON.stringify(this.keys), { mode: 0o600, flag: 'wx' });
    }
    store.db.exec(`CREATE TABLE IF NOT EXISTS push_devices(id TEXT PRIMARY KEY,subscription TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS push_watches(thread_id TEXT PRIMARY KEY,state TEXT,source_updated INTEGER,touched_at INTEGER NOT NULL,checked_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS push_deliveries(id TEXT NOT NULL,device_id TEXT NOT NULL,thread_id TEXT NOT NULL,kind TEXT NOT NULL,created_at INTEGER NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL,PRIMARY KEY(id,device_id));`);
    // Keep the original five-column watch table usable by earlier service versions.
    store.db.exec(`CREATE TABLE IF NOT EXISTS push_binding_epochs(
      device_id TEXT PRIMARY KEY REFERENCES push_devices(id) ON DELETE CASCADE,epoch TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_recorded_watches(
      thread_id TEXT PRIMARY KEY REFERENCES push_watches(thread_id) ON DELETE CASCADE,recorded TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_native_submissions(
      request_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES push_watches(thread_id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,turn_id TEXT,checked_at INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS push_native_thread ON push_native_submissions(thread_id,checked_at);`);
  }
  config() { return { publicKey: this.keys.publicKey, scope: 'pocket', machineId: this.machineId, deviceCount: this.devices().length }; }
  devices() { return this.store.db.prepare('SELECT * FROM push_devices WHERE updated_at>?').all(this.now() - 30 * DAY); }
  subscriptionState(endpoint) { return { enabled: typeof endpoint === 'string' && !!this.store.db.prepare('SELECT id FROM push_devices WHERE id=? AND updated_at>?').get(hash(endpoint), this.now() - 30 * DAY) }; }
  subscribe(input) {
    const subscription = validateSubscription(input), id = hash(subscription.endpoint);
    const now = this.now(), encoded = JSON.stringify(subscription);
    const previous = this.store.db.prepare('SELECT * FROM push_devices WHERE id=?').get(id);
    const active = previous && previous.updated_at > now - 30 * DAY;
    if (!active && this.devices().length >= 10) throw new AppError('已达到 10 台通知设备上限', 409);
    const renewal = active && previous.subscription === encoded;
    const db = this.store.db;
    db.exec('SAVEPOINT push_subscribe');
    try {
      if (!renewal) db.prepare('DELETE FROM push_deliveries WHERE device_id=?').run(id);
      db.prepare(`INSERT INTO push_devices VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        subscription=excluded.subscription,created_at=excluded.created_at,updated_at=excluded.updated_at`)
        .run(id, encoded, renewal ? previous.created_at : now, now);
      if (!renewal) db.prepare(`INSERT INTO push_binding_epochs VALUES(?,lower(hex(randomblob(16))))
        ON CONFLICT(device_id) DO UPDATE SET epoch=excluded.epoch`).run(id);
      db.exec('RELEASE push_subscribe');
    } catch (error) {
      db.exec('ROLLBACK TO push_subscribe; RELEASE push_subscribe');
      throw error;
    }
    return { enabled: true };
  }
  unsubscribe(endpoint) {
    if (typeof endpoint !== 'string' || endpoint.length > 2048) throw new AppError('通知订阅无效', 400);
    const id = hash(endpoint);
    this.store.db.prepare('DELETE FROM push_devices WHERE id=?').run(id);
    this.store.db.prepare('DELETE FROM push_deliveries WHERE device_id=?').run(id);
    return { enabled: false };
  }
  followSubmission(id, turnId) {
    if (this.desktop.isLifecycleBlocked?.(id)) return;
    if (this.stopped || !this.devices().length || typeof turnId !== 'string') return;
    const previous = this.store.db.prepare(watchQuery + ' WHERE w.thread_id=?').get(id);
    const recorded = JSON.parse(previous?.recorded || '{}');
    // An accepted submission is a baseline even if the first browser history read never completed.
    // Preserve actual pending requests until the owner confirms that they are resolved.
    const state = previous?.state ? JSON.parse(previous.state) : { turn: turnId, status: 'accepted', requests: [] };
    if (recorded.queueOnly) {
      state.turn = turnId;
      state.status = 'accepted';
      delete recorded.queueOnly;
      this.store.db.prepare('UPDATE push_recorded_watches SET recorded=? WHERE thread_id=?').run(JSON.stringify(recorded),id);
    }
    state.active = true;
    this.store.db.prepare('INSERT INTO push_watches(thread_id,state,source_updated,touched_at,checked_at) VALUES(?,?,?,?,0) ON CONFLICT(thread_id) DO UPDATE SET state=excluded.state,touched_at=excluded.touched_at,checked_at=0')
      .run(id, JSON.stringify(state), previous?.source_updated ?? null, this.now());
    this.trimWatches();
  }
  followNativeSubmission(id, requestId, createdAt) {
    const now = this.now();
    if (this.stopped || this.desktop.isLifecycleBlocked?.(id) || !this.devices().length || !uuid(id) || !uuid(requestId) ||
        !Number.isSafeInteger(createdAt) || createdAt <= 0 || createdAt > now || createdAt < now - 7 * DAY) return;
    this.store.db.prepare('DELETE FROM push_watches WHERE thread_id=? AND touched_at<?').run(id, now - 7 * DAY);
    const added = this.store.db.prepare('INSERT OR IGNORE INTO push_watches(thread_id,touched_at,checked_at) VALUES(?,?,0)').run(id,createdAt);
    if (added.changes) {
      this.store.db.prepare('INSERT INTO push_recorded_watches(thread_id,recorded) VALUES(?,?)').run(id,JSON.stringify({queueOnly:true}));
    } else {
      this.store.db.prepare('UPDATE push_watches SET touched_at=MAX(touched_at,?),checked_at=0 WHERE thread_id=?').run(createdAt,id);
    }
    this.store.db.prepare('INSERT OR IGNORE INTO push_native_submissions(request_id,thread_id,created_at) VALUES(?,?,?)')
      .run(requestId, id, createdAt);
    this.trimWatches();
  }
  trimWatches() {
    this.store.db.prepare('DELETE FROM push_watches WHERE thread_id NOT IN(SELECT thread_id FROM push_watches ORDER BY touched_at DESC LIMIT 100)').run();
  }
  watch(id, history) {
    if (this.desktop.isLifecycleBlocked?.(id) || this.stopped || !this.devices().length || !scoped(id, history)) return;
    this.applyHistory(id, history, true);
    this.trimWatches();
  }
  applyHistory(id, history, opened) {
    const thread = this.store.thread(id), state = stateOf(history), now = this.now();
    if (opened) this.store.db.prepare('DELETE FROM push_watches WHERE thread_id=? AND touched_at<?').run(id, now - 7 * DAY);
    const watch = this.store.db.prepare(watchQuery + ' WHERE w.thread_id=?').get(id);
    if (!watch && !opened) return;
    const previous = watch?.state ? JSON.parse(watch.state) : null;
    const recorded = watch?.recorded ? JSON.parse(watch.recorded) : {};
    const firstOpen = opened && recorded.queueOnly;
    if (firstOpen) delete recorded.queueOnly;
    const record = nativeRecord(id, history, now);
    if (record && advances(recorded.latest, record)) {
      if (recorded.latest?.turnId === record.turnId && ended(recorded.latest.status) && !ended(record.status)) {
        this.store.db.prepare(`UPDATE push_deliveries SET status='superseded'
          WHERE thread_id=? AND id IN (?,?) AND status='pending' AND created_at<?`)
          .run(id,hash(`${id}:completed:${record.turnId}`),hash(`${id}:failed:${record.turnId}`),record.at);
      }
      const followsTurn = recorded.latest?.turnId === record.turnId && !ended(recorded.latest.status);
      const afterOpening = recorded.since != null &&
        (record.at > recorded.since || (followsTurn && record.at === recorded.since));
      const activeOwner = !recorded.queueOnly && !firstOpen && previous?.active && previous.turn === record.turnId &&
        record.at >= (recorded.since ?? watch.touched_at);
      if (final(record.status) && record.at >= now - DELIVERY_LIFETIME &&
          (afterOpening || activeOwner))
        this.enqueue(id, record.status, record.turnId, record.at);
      recorded.latest = record;
    }
    if (opened && recorded.since == null) recorded.since = now;
    if (state && !recorded.queueOnly) this.observe(id, state, firstOpen ? null : previous, recorded.latest);
    if (firstOpen && !state)
      this.store.db.prepare('UPDATE push_watches SET state=NULL WHERE thread_id=?').run(id);
    const pending = this.store.db.prepare('SELECT MIN(created_at) AS since FROM push_native_submissions WHERE thread_id=?').get(id);
    if (pending.since != null) recorded.terminals = recentTerminals(id, history, now, pending.since);
    else delete recorded.terminals;
    const checkedAt = opened && (!state || pending.since != null) ? watch?.checked_at ?? 0 : now;
    this.store.db.prepare(`INSERT INTO push_watches(thread_id,state,source_updated,touched_at,checked_at) VALUES(?,?,?,?,?)
      ON CONFLICT(thread_id) DO UPDATE SET state=COALESCE(excluded.state,push_watches.state),
        source_updated=COALESCE(excluded.source_updated,push_watches.source_updated),
        touched_at=excluded.touched_at,checked_at=excluded.checked_at`)
      .run(id, state ? JSON.stringify(state) : null, state ? thread.updatedAt : null, opened ? now : watch.touched_at, checkedAt);
    this.store.db.prepare(`INSERT INTO push_recorded_watches(thread_id,recorded) VALUES(?,?)
      ON CONFLICT(thread_id) DO UPDATE SET recorded=excluded.recorded`).run(id, JSON.stringify(recorded));
  }
  async reconcileNative(id, history) {
    const db = this.store.db, now = this.now();
    const readWatch = () => db.prepare(watchQuery + ' WHERE w.thread_id=?').get(id);
    const watch = readWatch();
    if (!watch) return;
    const live = stateOf(history);
    const liveEnd = live && uuid(live.turn) && ended(live.status);
    const initial = JSON.parse(watch.recorded || '{}');
    const saved = (initial.terminals || []).filter(r => ended(r.status) && r.at >= now - DELIVERY_LIFETIME);
    if (!liveEnd && !saved.length) return;

    // On this tick, resolve at most one unchecked queue UUID. Its receipt can
    // arrive after newer turns or after the web client has disconnected.
    const latestAt = liveEnd ? now : Math.max(...saved.map(r => r.at));
    const pending = db.prepare(`SELECT request_id FROM push_native_submissions WHERE thread_id=? AND turn_id IS NULL
      AND created_at<=? AND checked_at<=? ORDER BY checked_at,created_at,request_id LIMIT 1`).get(id,latestAt,now-10000);
    if (pending && this.desktop.officialQueue) {
      db.prepare('UPDATE push_native_submissions SET checked_at=? WHERE thread_id=? AND request_id=?').run(now,id,pending.request_id);
      try {
        const receipt = await this.desktop.officialQueue.check(id,pending.request_id);
        if (this.stopped || this.desktop.isLifecycleBlocked?.(id)) return;
        if (receipt?.requestId === pending.request_id && (receipt.threadId == null || receipt.threadId === id)) {
          if (receipt.status === 'rejected')
            db.prepare('DELETE FROM push_native_submissions WHERE thread_id=? AND request_id=?').run(id,pending.request_id);
          if (receipt.status === 'accepted' && uuid(receipt.turnId))
            db.prepare('UPDATE push_native_submissions SET turn_id=? WHERE thread_id=? AND request_id=?').run(receipt.turnId,id,pending.request_id);
        }
      } catch {
        if (this.stopped) return;
        // Other UUIDs may already have a confirmed turn.
      }
    }
    const current = readWatch();
    if (!current || this.desktop.isLifecycleBlocked?.(id)) return;
    const stored = JSON.parse(current.recorded || '{}');
    const terminals = new Map((stored.terminals || []).map(r => [r.turnId,r]));
    const owner = current.state && JSON.parse(current.state);
    const matchingLive = liveEnd && owner?.turn === live.turn && owner.status === live.status;
    const ids = [...new Set([...terminals.keys(),...(matchingLive ? [live.turn] : [])])];
    if (!ids.length) return;
    const claims = db.prepare(`SELECT * FROM push_native_submissions WHERE thread_id=? AND turn_id IN (${ids.map(()=>'?').join(',')})`).all(id,...ids);
    for (const claim of claims) {
      let terminal = terminals.get(claim.turn_id);
      if (!terminal && matchingLive && claim.turn_id === live.turn && claim.created_at >= now - DELIVERY_LIFETIME) {
        // No native end time in the live snapshot. A recent exact submission
        // bounds the entire turn within the delivery window.
        terminal = { status:live.status, at:now };
      }
      if (!terminal || !ended(terminal.status) || terminal.at < claim.created_at ||
          terminal.at < this.now() - DELIVERY_LIFETIME) continue;
      if (final(terminal.status)) this.enqueue(id,terminal.status,claim.turn_id,terminal.at);
      db.prepare('DELETE FROM push_native_submissions WHERE thread_id=? AND request_id=?').run(id,claim.request_id);
    }
    if (stored.queueOnly)
      db.prepare('DELETE FROM push_watches WHERE thread_id=? AND NOT EXISTS(SELECT 1 FROM push_native_submissions WHERE thread_id=?)').run(id,id);
  }
  observe(id, next, previous, recorded) {
    const activeRequests = new Set(next.requests.map(key => hash(`${id}:attention:${key}`)));
    for (const delivery of this.store.db.prepare("SELECT id FROM push_deliveries WHERE thread_id=? AND kind='attention' AND status='pending'").all(id))
      if (!activeRequests.has(delivery.id)) this.store.db.prepare("UPDATE push_deliveries SET status='resolved' WHERE id=?").run(delivery.id);
    if (!previous) return; // Do not notify old completions when first opening a task.
    const alreadyRecorded = recorded?.turnId === next.turn && ended(recorded.status);
    if (!alreadyRecorded && next.turn && final(next.status) && (next.turn !== previous.turn || next.status !== previous.status))
      this.enqueue(id, next.status, next.turn);
    for (const key of next.requests) if (!previous.requests.includes(key)) this.enqueue(id, 'attention', key);
  }
  enqueue(threadId, kind, key, eventAt = this.now()) {
    const now = this.now(), id = hash(`${threadId}:${kind}:${key}`);
    if (final(kind)) {
      const opposite = hash(`${threadId}:${kind === 'completed' ? 'failed' : 'completed'}:${key}`);
      if (this.store.db.prepare("SELECT 1 FROM push_deliveries WHERE id=? AND status!='superseded' LIMIT 1").get(opposite)) return;
    }
    for (const device of this.devices().filter(d => d.created_at <= eventAt))
      this.store.db.prepare(`INSERT INTO push_deliveries(id,device_id,thread_id,kind,created_at,status,next_at) VALUES(?,?,?,?,?,'pending',?)
        ON CONFLICT(id,device_id) DO UPDATE SET status='pending',created_at=excluded.created_at,next_at=excluded.next_at,attempts=0
        WHERE push_deliveries.status='superseded' AND push_deliveries.created_at<excluded.created_at`)
      .run(id, device.id, threadId, kind, eventAt, now);
  }
  async tick() {
    if (this.stopped || this.running) return;
    this.running = true;
    try {
      const now = this.now();
      this.store.db.prepare('DELETE FROM push_watches WHERE touched_at<?').run(now - 7 * DAY);
      this.store.db.prepare('DELETE FROM push_deliveries WHERE created_at<?').run(now - 7 * DAY);
      this.store.db.prepare('DELETE FROM push_native_submissions WHERE created_at<?').run(now - 7 * DAY);
      this.store.db.prepare('DELETE FROM push_devices WHERE updated_at<?').run(now - 30 * DAY);
      if (!this.devices().length) return;
      await this.deliver();
      if (this.stopped) return;
      const candidates = this.store.db.prepare(watchQuery + ' ORDER BY w.checked_at ASC').all().filter(w => {
        let t; try { t = this.store.thread(w.thread_id); } catch { return false; }
        if (t.archived || t.missing || this.desktop.isLifecycleBlocked?.(w.thread_id) || now - w.checked_at < 10000) return false;
        const state = w.state ? JSON.parse(w.state) : null;
        const latest = w.recorded && JSON.parse(w.recorded).latest;
        return !state || state.active || state.requests.length || t.updatedAt !== w.source_updated ||
          (latest && !ended(latest.status)) || !!this.store.db.prepare('SELECT 1 FROM push_native_submissions WHERE thread_id=? LIMIT 1').get(w.thread_id);
      }).slice(0, 4);
      for (const watch of candidates) {
        if (this.stopped) return;
        try {
          const history = await this.desktop.history(watch.thread_id);
          if (this.stopped) return;
          if (!scoped(watch.thread_id,history) || this.desktop.isLifecycleBlocked?.(watch.thread_id)) continue;
          const current = this.store.db.prepare(watchQuery + ' WHERE w.thread_id=?').get(watch.thread_id);
          // The awaited history read must not erase a newer browser observation or submission.
          if (!current || ['state','recorded','touched_at','checked_at'].some(key => current[key] !== watch[key])) continue;
          this.applyHistory(watch.thread_id, history, false);
          await this.reconcileNative(watch.thread_id, history);
        } catch { /* A failed read is not a task completion. */ }
        finally {
          if (!this.stopped) this.store.db.prepare('UPDATE push_watches SET checked_at=? WHERE thread_id=?').run(this.now(), watch.thread_id);
        }
      }
      await this.deliver();
    } finally { this.running = false; }
  }
  async deliver() {
    if (this.stopped) return;
    const now = this.now();
    this.store.db.prepare("UPDATE push_deliveries SET status='expired' WHERE status='pending' AND created_at<?").run(now - DELIVERY_LIFETIME);
    const rows = this.store.db.prepare("SELECT p.*,d.subscription,d.created_at AS bound_at,e.epoch FROM push_deliveries p JOIN push_devices d ON d.id=p.device_id LEFT JOIN push_binding_epochs e ON e.device_id=d.id WHERE p.status='pending' AND p.next_at<=? ORDER BY p.created_at LIMIT 12").all(now);
    const stillPending = this.store.db.prepare(`SELECT 1 FROM push_deliveries p JOIN push_devices d ON d.id=p.device_id
      LEFT JOIN push_binding_epochs e ON e.device_id=d.id WHERE p.id=? AND p.device_id=? AND p.created_at=? AND p.next_at=? AND p.attempts=? AND p.status='pending'
        AND d.subscription=? AND d.created_at=? AND e.epoch IS ? AND d.created_at<=p.created_at AND d.updated_at>? AND p.created_at>=?`);
    for (const row of rows) {
      if (this.stopped) return;
      const current = () => {
        const at = this.now();
        return stillPending.get(row.id,row.device_id,row.created_at,row.next_at,row.attempts,row.subscription,row.bound_at,row.epoch,
          at - 30 * DAY,at - DELIVERY_LIFETIME);
      };
      if (this.desktop.isLifecycleBlocked?.(row.thread_id) || !current()) continue;
      try {
        const thread = this.store.thread(row.thread_id);
        if (thread.archived || thread.missing) {
          this.store.db.prepare("UPDATE push_deliveries SET status='resolved' WHERE id=? AND device_id=?").run(row.id, row.device_id);
          continue;
        }
        if (row.kind === 'attention') {
          const read = await this.desktop.history(row.thread_id);
          const fresh = scoped(row.thread_id, read) ? stateOf(read) : null;
          if (this.stopped) return;
          if (!current() || this.desktop.isLifecycleBlocked?.(row.thread_id)) continue;
          if (!fresh) {
            this.store.db.prepare('UPDATE push_deliveries SET next_at=? WHERE id=? AND device_id=?').run(this.now() + 30000, row.id, row.device_id);
            continue;
          }
          if (!fresh.requests.some(key => hash(`${row.thread_id}:attention:${key}`) === row.id)) {
            this.store.db.prepare("UPDATE push_deliveries SET status='resolved' WHERE id=? AND device_id=?").run(row.id, row.device_id);
            continue;
          }
        }
        // Another device may have been revoked or rebound while an earlier send awaited the push service.
        if (!current()) continue;
        await this.send(JSON.parse(row.subscription), JSON.stringify({ title: notificationTitle(this.store.thread(row.thread_id).title), body: labels[row.kind], machineId: this.machineId, threadId: row.thread_id, eventId: row.id }), {
          TTL: 120, urgency: row.kind === 'attention' ? 'high' : 'normal', timeout: 10000,
          vapidDetails: { subject: this.subject, ...this.keys },
        });
        if (this.stopped) return;
        if (!current()) continue;
        this.store.db.prepare("UPDATE push_deliveries SET status='sent',attempts=attempts+1 WHERE id=? AND device_id=?").run(row.id, row.device_id);
      } catch (e) {
        if (this.stopped) return;
        if (!current()) continue;
        if ([404, 410].includes(e.statusCode)) this.unsubscribe(JSON.parse(row.subscription).endpoint);
        else this.store.db.prepare('UPDATE push_deliveries SET status=?,attempts=attempts+1,next_at=? WHERE id=? AND device_id=?')
          .run(row.attempts >= 2 || (e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 429) ? 'failed' : 'pending', this.now() + 30000 * (row.attempts + 1), row.id, row.device_id);
      }
    }
  }
  start() { this.stopped = false; this.timer = setInterval(() => void this.tick().catch(() => {}), 10000); this.timer.unref(); }
  stop() { this.stopped = true; clearInterval(this.timer); }
}
