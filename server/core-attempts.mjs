/** Pocket-owned durable transport receipts, never the Codex database. */
export class CoreAttempts {
  constructor(database) {
    this.database = database; this.durable = true;
    database.exec('CREATE TABLE IF NOT EXISTS original_core_attempts(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,fingerprint TEXT NOT NULL,turn_id TEXT,created_at INTEGER NOT NULL)');
  }
  lookup(id) {
    const row = this.database.prepare('SELECT thread_id,fingerprint,turn_id FROM original_core_attempts WHERE id=?').get(id);
    return row ? { identity: { threadId: row.thread_id, fingerprint: row.fingerprint }, turnId: row.turn_id } : null;
  }
  blocked(id) {
    const table = this.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dispatches'").get();
    return !!table && !!this.database.prepare("SELECT 1 FROM dispatches WHERE id=? AND status IN('unknown','accepted')").get(id);
  }
  claim(id, identity) {
    // Legacy receipts predate this transport ledger. Its absence must never
    // turn an already submitted Pocket request into a fresh Core execution.
    if (this.blocked(id)) return false;
    this.database.prepare('INSERT OR IGNORE INTO original_core_attempts(id,thread_id,fingerprint,created_at) VALUES(?,?,?,?)').run(id, identity.threadId, identity.fingerprint, Date.now());
    const row = this.lookup(id);
    if (row.identity.threadId !== identity.threadId || row.identity.fingerprint !== identity.fingerprint) throw Object.assign(new Error('request_identity_mismatch'), { code: 'request_identity_mismatch' });
    return this.database.prepare('SELECT changes() AS changed').get().changed === 1;
  }
  accepted(id, turnId) { this.database.prepare('UPDATE original_core_attempts SET turn_id=COALESCE(turn_id,?) WHERE id=?').run(turnId, id); }
}
