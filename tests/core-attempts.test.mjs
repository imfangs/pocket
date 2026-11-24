import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CoreAttempts } from '../server/core-attempts.mjs';

test('legacy unknown and accepted Pocket receipts cannot become fresh Core submissions', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('CREATE TABLE dispatches(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,status TEXT NOT NULL)');
    const attempts = new CoreAttempts(database);
    for (const status of ['unknown', 'accepted']) {
      const id = `legacy-${status}`;
      database.prepare('INSERT INTO dispatches VALUES(?,?,?)').run(id, 'thread', status);
      assert.equal(attempts.claim(id, { threadId: 'thread', fingerprint: 'text' }), false);
      assert.equal(attempts.lookup(id), null);
    }
    database.prepare('INSERT INTO dispatches VALUES(?,?,?)').run('fresh', 'thread', 'pending');
    assert.equal(attempts.claim('fresh', { threadId: 'thread', fingerprint: 'text' }), true);
    assert.equal(attempts.claim('fresh', { threadId: 'thread', fingerprint: 'text' }), false);
    assert.equal(database.prepare('SELECT count(*) AS n FROM original_core_attempts').get().n, 1);
  } finally { database.close(); }
});
