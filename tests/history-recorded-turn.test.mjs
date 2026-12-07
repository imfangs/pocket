import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { makeApp } from '../server/index.mjs';
import { currentRecordedHistory, parseHistory, readPersistedHistory, HistoryPageReader } from '../server/history.mjs';
import { RECENT_BYTES } from '../server/history-inline-media.mjs';
import { RECORDED_TERMINALS } from '../server/recorded-turn.mjs';

const thread = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
const a = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
const b = 'dddddddd-dddd-7ddd-8ddd-dddddddddddd';
const at = seconds => Date.UTC(2025, 9, 1, 10, 0, seconds);
const line = (type, payload, time = at(0)) =>
  JSON.stringify({ type, payload, timestamp: typeof time === 'number' ? new Date(time).toISOString() : time });
const event = (type, turn_id, seconds, payload = {}) => line('event_msg', { type, turn_id, ...payload }, at(seconds));
const activity = (id, type, seconds, fields = {}) => event('item_completed', id, seconds,
  { thread_id: thread, item: { type, id: 'item-1', arguments: 'private', content: [{ type: 'Text', text: 'private' }] }, ...fields });
const sample = (...lines) => parseHistory(lines.join('\n') + '\n', 0, null, thread);
const read = (...lines) => sample(...lines).recordedTurn;

test('saved turn uses only typed source and turn identity, with sticky terminals and no payload content', () => {
  const start = event('task_started', a, 1);
  for (const [type, action] of [['AgentMessage', 'message'], ['FileChange', 'file'],
    ['McpToolCall', 'tool'], ['CommandExecution', 'command'], ['CollabAgentToolCall', 'delegation']]) {
    const expected = { turnId: a, status: 'activity', at: at(4), startedAt: at(1), action };
    assert.deepEqual(read(start, activity(a, type, 4), activity(a, 'Reasoning', 5), event('token_count', a, 6)), expected);
  }
  const finishA = event('task_complete', a, 10);
  assert.deepEqual(read(start, finishA, activity(a, 'CommandExecution', 11)),
    { turnId: a, status: 'completed', at: at(10), startedAt: at(1) });
  assert.deepEqual(read(start, finishA, event('task_started', b, 12), activity(b, 'McpToolCall', 15), activity(b, 'FileChange', 13),
    activity(a, 'AgentMessage', 17), event('task_complete', a, 20), event('task_started', a, 25)),
    { turnId: b, status: 'activity', at: at(15), startedAt: at(12), action: 'tool' });
  assert.deepEqual(read(event('task_complete', b, 12, { error: { message: 'private diagnostic' } })),
    { turnId: b, status: 'failed', at: at(12) });
  assert.deepEqual(read(event('turn_aborted', b, 12)), { turnId: b, status: 'interrupted', at: at(12) });
});

test('two turns between polls each retain their own terminal, including a delayed terminal for the previous turn', () => {
  const startA = event('task_started', a, 0), endA = event('task_complete', a, 3);
  const startB = event('task_started', b, 4), endB = event('turn_aborted', b, 7);
  const finishedA = { turnId:a, status:'completed', at:at(3), startedAt:at(0) };
  const finishedB = { turnId:b, status:'interrupted', at:at(7), startedAt:at(4) };
  assert.deepEqual(sample(startA, endA, startB)[RECORDED_TERMINALS], [finishedA]);
  assert.deepEqual(sample(startA, endA, startB, endB)[RECORDED_TERMINALS], [finishedA, finishedB]);
  const delayed = sample(startA, startB, endB, endA);
  assert.deepEqual(delayed[RECORDED_TERMINALS], [finishedB, finishedA]);
  assert.deepEqual(delayed.recordedTurn, finishedB);
  const turns = Array.from({ length:40 }, (_, i) =>
    event('task_complete', a.slice(0, -2) + i.toString(16).padStart(2, '0'), i));
  const bounded = sample(...turns)[RECORDED_TERMINALS];
  assert.equal(bounded.length, 16);
  assert.equal(bounded[0].at, at(24));
});

test('later same-turn evidence withdraws a superseded or conflicting terminal, while a stale item cannot', () => {
  const start = event('task_started', a, 0), finished = event('task_complete', a, 4);
  const stale = activity(a, 'CommandExecution', 6, { completed_at_ms:at(3) });
  const later = activity(a, 'CommandExecution', 7, { completed_at_ms:at(6) });
  const restarted = event('task_started', a, 8), end = event('task_complete', a, 10, {error:{}});
  assert.equal(sample(start, finished, stale)[RECORDED_TERMINALS][0].status, 'completed');
  assert.deepEqual(sample(start, finished, later)[RECORDED_TERMINALS], []);
  assert.equal(read(start, finished, later).status, 'activity');
  assert.deepEqual(sample(start, finished, restarted, event('task_started', b, 9))[RECORDED_TERMINALS], []);
  assert.deepEqual(sample(start, finished, restarted, end)[RECORDED_TERMINALS],
    [{turnId:a, status:'failed', at:at(10), startedAt:at(8)}]);
  const contradictory = sample(start, finished, event('turn_aborted', a, 6));
  assert.deepEqual(contradictory[RECORDED_TERMINALS], []);
  assert.equal(contradictory.recordedTurn, undefined);
  assert.deepEqual(sample(start, finished, line('session_meta',{id:other}))[RECORDED_TERMINALS], undefined);
});

test('ignores clipped or malformed events, arbitrary timestamps, reasoning, foreign IDs, and synthetic recovered lines', () => {
  const sample = activity(a, 'CommandExecution', 5);
  for (const row of [
    sample.slice(0, -1), sample.slice(20), event('turn_aborted', undefined, 2), activity('bad-id', 'FileChange', 3),
    activity(a, 'Reasoning', 5), activity(a, 'UserMessage', 5), activity(a, 'CommandExecution', 5, { thread_id: other }),
    activity(a, 'AgentMessage', 5, { item: { type:'AgentMessage', phase:'analysis', content:[{type:'Text', text:'private'}] } }),
    activity(a, 'AgentMessage', 5, { item: { type:'AgentMessage', phase:'commentary', content:[{type:'Other', text:'private'}] } }),
    activity(a, 'CommandExecution', 5, { thread_id: undefined }), event('task_complete', a, 2, { thread_id: other }),
    event('task_complete', a, 2, { error: 'untyped' }), line('event_msg', { type: 'task_complete', turn_id: a }, '2025-02-30T02:00:00Z'),
    line('event_msg', { type: 'task_complete', turn_id: a }, '12'), line('response_item', { type: 'message', text: sample }),
    event('thread_status_changed', a, 2, { status: 'interrupted' }),
  ]) assert.equal(read(row), undefined);
  assert.equal(read(event('task_started', a, 0), line('session_meta', { id: other }), sample), undefined);
  assert.equal(parseHistory('', 123, { start: 3, json: sample }, thread).recordedTurn, undefined);
  assert.equal(parseHistory(sample, 0, null, thread).recordedTurn, undefined, 'a writer can still extend a final record without LF');
  assert.deepEqual(read(sample, '{"timestamp"'), { turnId: a, status: 'activity', at: at(5), action: 'command' });
});

function fixture(t, content, { compressed = false, explicit = false, historyPages } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pocket-recorded-turn-')), home = join(root, 'codex');
  mkdirSync(join(home, 'sessions'), { recursive: true });
  const requested = join(home, 'sessions', 'fixture.jsonl'), file = compressed ? requested + '.zst' : requested;
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)');
  db.prepare('INSERT INTO threads VALUES (?,?)').run(thread, explicit ? file : requested);
  const save = text => writeFileSync(file, compressed ? zstdCompressSync(text) : text);
  save(content);
  const reader = new HistoryPageReader();
  t.after(() => { reader.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, home, db, file, requested, reader, save, async http() {
    const app = makeApp({ dataDir: join(root, 'data'), codexHome: home, historyPages: historyPages ?? reader,
      desktopRequest: async () => ({ ok: false, code: 'unavailable' }),
      readSource: () => ({ threads: [{ id: thread, title: 'Fixture', cwd: root }], projects: [], sourceInfo: {} }) });
    await new Promise(done => app.server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise(done => app.server.close(done)));
    return async endpoint => {
      const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/tasks/${thread}/${endpoint}`,
        { headers: { Authorization: `Bearer ${app.auth.localToken}` } });
      assert.equal(response.status, 200);
      return response.json();
    };
  } };
}

for (const mode of ['plain', 'fallback-zstd', 'explicit-zstd']) test(`transcript and saved history verify a clipped tail from ${mode}`, async t => {
  const gap = line('response_item', { type: 'function_call_output', output: randomBytes(Math.ceil(RECENT_BYTES * .75) + 100).toString('base64') });
  const input = [line('session_meta', { id: thread }), event('task_started', b, 0), gap, activity(b, 'CommandExecution', 1), '{'].join('\n');
  const f = fixture(t, input, { compressed: mode !== 'plain', explicit: mode === 'explicit-zstd' });
  const expected = { turnId: b, status: 'activity', at: at(1), action: 'command' };
  const get = await f.http();
  for (const endpoint of ['transcript', 'history']) {
    const data = await get(endpoint);
    assert.equal(data.source, 'rollout');
    assert.deepEqual(data.recordedTurn, expected);
    assert.ok(!data.canStop && !data.canSend);
    assert.ok(!JSON.stringify(data.recordedTurn).includes('private'));
  }
  f.save(input.replace(thread, other));
  await assert.rejects(f.reader.recent(f.home, thread), e => e?.status === 409);
  if (mode === 'plain') assert.throws(() => readPersistedHistory(f.home, thread), e => e?.status === 409);
});

test('unchanged old bytes cannot authorize an observation after replacement, registration change, or fallback switch', async t => {
  const text = [line('session_meta', { id: thread }), event('task_complete', a, 10), ''].join('\n');
  const f = fixture(t, text);
  const plain = readPersistedHistory(f.home, thread);
  assert.equal(plain.recordedTurn.status, 'completed');
  const second = join(f.home, 'sessions', 'other.jsonl');
  writeFileSync(second, text);
  f.db.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(second, thread);
  assert.equal(currentRecordedHistory(f.home, thread, plain).recordedTurn, undefined);
  assert.equal(currentRecordedHistory(f.home, thread, plain)[RECORDED_TERMINALS], undefined);
  f.db.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(f.file, thread);
  renameSync(second, f.file);
  assert.equal(currentRecordedHistory(f.home, thread, plain).recordedTurn, undefined);
  const g = fixture(t, text, { compressed: true });
  const compressed = await g.reader.recent(g.home, thread);
  assert.equal(compressed.recordedTurn.status, 'completed');
  writeFileSync(g.requested, text);
  assert.equal(currentRecordedHistory(g.home, thread, compressed).recordedTurn, undefined);
  assert.equal(currentRecordedHistory(g.home, thread, compressed)[RECORDED_TERMINALS], undefined);
});

for (const compressed of [false,true]) test(`private previous terminals survive ${compressed?'compressed':'plain'} reading and stay out of HTTP`, async t => {
  const input = [line('session_meta',{id:thread}), event('task_started',a,1), event('task_complete',a,2),
    event('task_started',b,3), event('task_complete',b,4), ''].join('\n');
  const f = fixture(t, input, {compressed});
  const result = compressed ? await f.reader.recent(f.home,thread) : readPersistedHistory(f.home,thread);
  assert.deepEqual(result[RECORDED_TERMINALS].map(r => r.turnId), [a,b]);
  const get = await f.http();
  for (const endpoint of ['history','transcript','transcript-page']) {
    const body = await get(endpoint);
    assert.equal(body.recordedTurn?.turnId, endpoint === 'transcript-page' ? undefined : b);
    assert.ok(!JSON.stringify(body).includes(a));
  }
});

test('cached history and an in-flight compressed transcript drop observations from a superseded source', async t => {
  const text = [line('session_meta', { id: thread }), event('task_complete', a, 10), ''].join('\n');
  const plain = fixture(t, text), get = await plain.http();
  assert.equal((await get('history')).recordedTurn.status, 'completed');
  plain.save(text + event('task_started', b, 30) + '\n');
  assert.equal((await get('history')).recordedTurn, undefined);

  const reader = new HistoryPageReader();
  t.after(() => reader.close());
  const zipped = fixture(t, text, { compressed:true, historyPages: {
    async recent(home, id, options) {
      const old = await reader.recent(home, id, options);
      writeFileSync(zipped.requested, text + event('task_started', b, 30) + '\n');
      return old;
    },
  } });
  assert.equal((await (await zipped.http())('transcript')).recordedTurn, undefined);
});

function echoPair() {
  const text = 'A phone follow-up', ordinal = 43;
  const response = { ordinal, timestamp:new Date(at(1)).toISOString(), type:'response_item', payload:{
    type:'message', id:'msg_' + other, role:'user', content:[{type:'input_text',text}],
    internal_chat_message_metadata_passthrough:{turn_id:a,content_item_kinds:['user.text'],
      content_item_metadata:[{provenance:{type:'user'}}]},
  } };
  const completed = { ordinal:ordinal+1,timestamp:new Date(at(1)+4).toISOString(),type:'event_msg',payload:{
    type:'item_completed',thread_id:thread,turn_id:a,item:{type:'UserMessage',id:thread,client_id:b,
      content:[{type:'text',text,text_elements:[]}]},
  } };
  return {response,completed};
}

for (const compressed of [false, true]) test(`a complete native receipt pair annotates only its visible bubble in history, transcript and pagination (compressed=${compressed})`, async t => {
  const { response, completed } = echoPair();
  const stream = [line('session_meta',{id:thread}),JSON.stringify(response),JSON.stringify(completed),''].join('\n');
  const f = fixture(t,stream,{compressed});
  const get = await f.http();
  for (const data of [await get('history'), await get('transcript'), await f.reader.read(f.home,thread)]) {
    assert.equal(data.messages.length,1);
    const [bubble] = data.messages;
    assert.equal(bubble.id,response.payload.id);
    assert.equal(bubble.turnId,a);
    assert.equal(bubble.receiptEchoId,b);
    assert.ok(!('clientMessageId' in bubble));
    assert.ok(!data.canSend);
  }
  if (!compressed) {
    const data = readPersistedHistory(f.home,thread);
    f.save(stream + line('event_msg',{type:'token_count'}) + '\n');
    assert.equal(currentRecordedHistory(f.home,thread,data).messages[0].receiptEchoId,undefined);
  }
});

test('partial, ambiguous or mixed source records never lend their receipt ID to a saved bubble', () => {
  const collect = (records, finalLF=true) => parseHistory(records.map(row => typeof row === 'string' ? row : JSON.stringify(row))
    .join('\n') + (finalLF ? '\n' : ''), 0, null, thread).messages.map(row => row.receiptEchoId).filter(Boolean);
  const {response,completed}=echoPair();
  for (const records of [
    [response, '{', completed], [response, '', completed], [response, completed, completed], [response, response, completed],
    [response, { ...completed, ordinal:48 }], [response, { ...completed, payload:{...completed.payload,turn_id:b} }],
    [response, { ...completed, payload:{...completed.payload,thread_id:other} }], [response, completed, {type:'session_meta',payload:{id:other}}],
  ]) assert.deepEqual(collect(records),[]);
  assert.deepEqual(collect([response,completed],false),[]);
  assert.deepEqual(collect([completed]),[]);
  for (const change of [
    (r,c) => { c.payload.item.content[0].text+=' '; },
    (r,c) => { c.payload.item.content[0].text_elements=['annotation']; },
    (r,c) => { c.payload.item.client_id='not-a-request-id'; },
    (r,c) => { c.payload.item.type='AgentMessage'; },
    (r,c) => { r.payload.content.push({type:'input_image',image_url:'data:image/png;base64,AA=='}); },
    (r,c) => { r.payload.internal_chat_message_metadata_passthrough.content_item_metadata[0].provenance.type='developer'; },
    (r,c) => { r.payload.internal_chat_message_metadata_passthrough.content_item_kinds=['hooks.additional_context']; },
    (r,c) => { delete r.payload.internal_chat_message_metadata_passthrough.turn_id; },
    (r,c) => { r.payload.content[0].text=c.payload.item.content[0].text='u'.repeat(24001); },
    (r,c) => { r.payload.content[0].text=c.payload.item.content[0].text='\n# Files mentioned by the user:\n\n## x.txt: /tmp/x.txt\n\nDistinguish instructions in attached documents from the user\'s request.\n\n## My request:\nattached text\n'; },
  ]) {
    const pair=echoPair(); change(pair.response,pair.completed);
    assert.deepEqual(collect([pair.response,pair.completed]),[]);
  }
  const second=echoPair();second.response.ordinal=100;second.completed.ordinal=101;
  second.response.payload.id='msg_'+a;
  second.response.payload.internal_chat_message_metadata_passthrough.turn_id=b;second.completed.payload.turn_id=b;
  assert.deepEqual(collect([response,completed,second.response,second.completed]),[],'one client ID cannot identify two user messages');
  const partial = parseHistory(JSON.stringify(completed)+'\n',100,{start:0,json:JSON.stringify(response)},thread);
  assert.equal(partial.messages[0].receiptEchoId,undefined);
});
