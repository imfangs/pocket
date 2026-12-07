import { parentPort, workerData } from 'node:worker_threads';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { visibleContent, parseHistory, registeredRolloutPath, currentRecordedHistory } from './history.mjs';
import { historyMessageProjection, selectHistoryQuestions } from './history-message.mjs';
import { HistoryRecordBuffer, RecentMediaBoundary, RECENT_BYTES, MEDIA_PROJECTION_THRESHOLD } from './history-inline-media.mjs';
import { resolveHistorySource, iterateHistoryChunks, readHistoryRanges } from './history-source.mjs';
import { AppError } from './store.mjs';
import { POCKET_CONTENT } from './pocket-content.mjs';
import { RECORDED_TERMINALS } from './recorded-turn.mjs';
import { RecordedReceiptEchoes } from './recorded-receipt-echo.mjs';

const defaults = Object.freeze({ maxMessages: 100000, maxReferences: 200000, maxRecords: 1000000,
  maxIndexBytes: 24 * 1024 * 1024, maxCachedIndexBytes: 32 * 1024 * 1024,
  maxSnapshots: 4, maxRecordBytes: 8 * 1024 * 1024, ttlMs: 15 * 60 * 1000 });
const limits = Object.fromEntries(Object.entries(defaults).map(([key, maximum]) =>
  [key, Math.max(1, Math.min(maximum, workerData?.limits?.[key] ?? maximum))]));
const sourceLimits = workerData?.limits?.sourceLimits;
const secret = randomBytes(32), snapshots = new Map();
const digest = () => createHash('sha256');
const changed = () => new AppError('历史分页位置已失效，请重新载入历史', 409);
const exceeded = () => new AppError('这份会话历史超过了单次读取限制', 413);
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const validId = value => typeof value === 'string' && value.length <= 1024;

async function sourceFor(codexHome, threadId, signal) {
  const filePath = registeredRolloutPath(codexHome, threadId);
  return resolveHistorySource({ filePath, codexHome, threadId }, { limits: sourceLimits, signal });
}

function prune() {
  const now = Date.now();
  for (const [key, value] of snapshots) if (now - value.usedAt > limits.ttlMs) snapshots.delete(key);
  let bytes = [...snapshots.values()].reduce((sum, item) => sum + item.indexBytes, 0);
  while (snapshots.size > limits.maxSnapshots || bytes > limits.maxCachedIndexBytes) {
    const [key, oldest] = snapshots.entries().next().value;
    snapshots.delete(key); bytes -= oldest.indexBytes;
  }
}
function retain(snapshot) {
  snapshot.usedAt = Date.now();
  snapshots.delete(snapshot.key);
  snapshots.set(snapshot.key, snapshot);
  prune();
}

function cursor(snapshot, before) {
  const payload = Buffer.from(JSON.stringify([1, snapshot.key, before])).toString('base64url');
  return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
}
function decodeCursor(value) {
  try {
    const [payload, signed, extra] = value.split('.');
    const expected = createHmac('sha256', secret).update(payload).digest();
    const actual = Buffer.from(signed, 'base64url');
    if (extra || actual.length !== expected.length) throw new Error();
    const [version, key, before] = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (version !== 1 || typeof key !== 'string' || !Number.isSafeInteger(before) || before < 0) throw new Error();
    // A server/worker restart rotates its in-memory signing key. Well-formed
    // old tokens require the same reload path as an evicted snapshot.
    if (!timingSafeEqual(actual, expected)) throw changed();
    return { key, before };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('历史分页位置无效', 400);
  }
}

// Keep only record positions and display metadata. Raw text exists for one
// bounded record, and for the last assistant while resolving compacted wrappers.
async function indexSource(source, prefixEnd = null, signal) {
  const echoes = new RecordedReceiptEchoes(source.threadId, Math.min(4096, limits.maxReferences, Math.floor(limits.maxIndexBytes / 256)));
  const rows = [], nativeIds = new Set(), summaries = new Set(), responses = new Map(), turns = new Map();
  let currentTurn = null, lastAssistant = null, records = 0, indexBytes = 0, questionReferences = 0;
  let line = new HistoryRecordBuffer(limits.maxRecordBytes, MEDIA_PROJECTION_THRESHOLD), offset = 0, byteEnd = 0;
  const hash = digest(), prefixHash = prefixEnd == null ? null : digest();
  function remember(collection, key, value) {
    if (!collection.has(key)) indexBytes += Buffer.byteLength(String(key)) + 128;
    if (collection instanceof Map) collection.set(key, value);
    else collection.add(key);
  }
  function record(input, start, end, complete = true) {
    const data = input.finish();
    if (!data) throw exceeded();
    if (++records > limits.maxRecords) throw exceeded();
    let value, echoRow;
    try { value = JSON.parse(data.media?.json ?? data.bytes.toString('utf8')); }
    catch { echoes.observe(null); return; } // A live append may finish with an incomplete record.
    const item = value.payload, timestamp = Date.parse(value.timestamp);
    const type = item?.type === 'turn_started' ? 'task_started' : item?.type === 'turn_complete' ? 'task_complete' : item?.type;
    if (value.type === 'event_msg' && type === 'item_completed' && item.item?.type === 'AgentMessage' && validId(item.item.id))
      remember(nativeIds, item.item.id);
    if (value.type === 'token_usage_record' && validId(item?.response_id) && lastAssistant)
      remember(responses, item.response_id, lastAssistant.row);
    if (value.type === 'compacted') {
      const summary = responses.get(item?.compaction_response_id);
      if (summary) remember(summaries, summary.offset);
      else if (lastAssistant?.text && typeof item?.message === 'string' && (
        item.message.trim() === lastAssistant.text.trim() ||
        item.message.trimEnd().endsWith('\n' + lastAssistant.text.trim())
      )) remember(summaries, lastAssistant.row.offset);
    }
    if (value.type === 'turn_context' && validId(item?.turn_id)) currentTurn = item.turn_id;
    if (value.type === 'event_msg' && ['task_started', 'task_complete', 'turn_aborted'].includes(type)) {
      const id = item.turn_id || (type === 'turn_aborted' ? currentTurn : null);
      if (validId(id) && Number.isFinite(timestamp)) {
        const turn = turns.get(id) || { startedAt: null, durationMs: null };
        if (type === 'task_started') {
          Object.assign(turn, { startedAt: timestamp, durationMs: null });
          currentTurn = id; lastAssistant = null;
        } else turn.durationMs = finite(item.duration_ms) ??
          (turn.startedAt == null ? null : finite(timestamp - turn.startedAt));
        remember(turns, id, turn);
      }
    }
    const projected = historyMessageProjection(value, complete ? source.threadId : null), displayItem = projected?.item;
    if (displayItem && ['user', 'assistant'].includes(displayItem.role) && displayItem.phase !== 'analysis' && displayItem.channel !== 'analysis') {
      const { text, hasMedia, attachmentPaths } = visibleContent(displayItem);
      if (text || hasMedia) {
        const row = { offset: start, length: end - start,
          id: validId(displayItem.id) && displayItem.id ? displayItem.id : `rollout:${start}`, role: displayItem.role,
          turnId: validId(displayItem.internal_chat_message_metadata_passthrough?.turn_id)
            ? displayItem.internal_chat_message_metadata_passthrough.turn_id : currentTurn,
          phase: validId(displayItem.phase) ? displayItem.phase : undefined,
          timestamp: Number.isFinite(timestamp) ? timestamp : null, textLength: Math.min(text.length, 24000),
          ...(projected.isQuestion && { isQuestion: true }),
          ...(projected.origin ? { origin: projected.origin } : {}) };
        // Regular rows can reread their indexed bytes on demand. A large image
        // may exceed the range budget by itself; retain only its visible metadata.
        if (data.media) row.mediaProjection = displayedText(text, attachmentPaths);
        if (row.isQuestion) {
          indexBytes += Buffer.byteLength(JSON.stringify([row.turnId, row.id])) + 128;
          questionReferences++;
        }
        indexBytes += Buffer.byteLength(JSON.stringify(row)) + 128;
        if (rows.length >= limits.maxMessages || indexBytes > limits.maxIndexBytes) throw exceeded();
        rows.push(row);
        echoRow = row;
        if (displayItem.role === 'assistant' && !row.isQuestion) lastAssistant = { row, text };
      }
    }
    echoes.observe(complete && !data.media ? value : null, echoRow);
    if (indexBytes > limits.maxIndexBytes || responses.size + nativeIds.size + turns.size + summaries.size + questionReferences > limits.maxReferences)
      throw exceeded();
  }
  for await (const chunk of iterateHistoryChunks(source, { limits: sourceLimits, signal })) {
    hash.update(chunk);
    if (prefixHash && byteEnd < prefixEnd) prefixHash.update(chunk.subarray(0, Math.min(chunk.length, prefixEnd - byteEnd)));
    byteEnd += chunk.length;
    let begin = 0;
    while (begin < chunk.length) {
      const lf = chunk.indexOf(10, begin), end = lf < 0 ? chunk.length : lf + 1;
      const piece = chunk.subarray(begin, end);
      line.push(piece);
      if (line.unreadable || (line.length > limits.maxRecordBytes && limits.maxRecordBytes < defaults.maxRecordBytes)) throw exceeded();
      if (lf < 0) break;
      record(line, offset, offset + line.length);
      offset += line.length; line = new HistoryRecordBuffer(limits.maxRecordBytes, MEDIA_PROJECTION_THRESHOLD); begin = end;
    }
  }
  if (line.length) record(line, offset, offset + line.length, false);
  echoes.apply();
  for (const row of rows) if (row.receiptEchoId) indexBytes += 64;
  if (indexBytes > limits.maxIndexBytes) throw exceeded();
  const messages = selectHistoryQuestions(rows.filter(row => row.textLength && (!summaries.has(row.offset) || nativeIds.has(row.id))),
    (first, question) => first === question ? question : { ...question, offset: first.offset, contentOffset: question.offset });
  const marked = new Set();
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i], duration = turns.get(row.turnId)?.durationMs;
    if (row.role === 'assistant' && !row.isQuestion && ['final', 'final_answer'].includes(row.phase) && duration != null && !marked.has(row.turnId)) {
      row.turnDurationMs = duration; marked.add(row.turnId);
    }
  }
  return { key: randomBytes(18).toString('hex'), source, messages, indexBytes, byteEnd,
    hash: hash.digest('hex'), prefixHash: prefixHash?.digest('hex'), validatedVersion: source.version, usedAt: Date.now() };
}

function displayedText(text, attachmentPaths) {
  return { text: text.slice(0, 24000), truncated: text.length > 24000,
    ...(text.length <= 24000 && attachmentPaths?.length ? { attachmentPaths } : {}) };
}

async function page({ codexHome, threadId, before: token, limit }, signal) {
  prune();
  const position = token ? decodeCursor(token) : null;
  let snapshot = position ? snapshots.get(position.key) : null;
  if (position && (!snapshot || snapshot.source.threadId !== threadId)) throw changed();
  const source = await sourceFor(codexHome, threadId, signal);
  if (position && (snapshot.source.codexHome !== source.codexHome || snapshot.source.identity !== source.identity)) throw changed();
  if (!snapshot) snapshot = [...snapshots.values()].find(value => value.source.threadId === threadId &&
    value.source.codexHome === source.codexHome && value.source.identity === source.identity && value.source.version === source.version);
  if (!snapshot) snapshot = await indexSource(source, null, signal);
  else if (snapshot.validatedVersion !== source.version) {
    // A larger file is not sufficient proof of append-only history. Verify its
    // entire old prefix in the worker, and refresh cross-boundary visibility so
    // a newly appended compacted event cannot expose an older internal summary.
    if (source.compression !== 'none' || source.size <= snapshot.source.size) throw changed();
    const current = await indexSource(source, snapshot.byteEnd, signal);
    if (current.prefixHash !== snapshot.hash || current.byteEnd < snapshot.byteEnd) throw changed();
    snapshot.messages = current.messages.filter(row => row.offset < snapshot.byteEnd);
    snapshot.validatedVersion = source.version;
  }
  const boundary = position?.before ?? snapshot.byteEnd;
  if (boundary > snapshot.byteEnd) throw changed();
  const selected = [];
  let budget = 160000, start = snapshot.messages.length;
  for (let i = snapshot.messages.length - 1; i >= 0; i--) {
    const row = snapshot.messages[i];
    if (row.offset >= boundary) continue;
    if (selected.length >= limit || row.textLength > budget) break;
    selected.push(row); budget -= row.textLength; start = i;
  }
  selected.reverse();
  const ranges = selected.filter(row => !row.mediaProjection)
    .map(row => ({ startOffset: row.contentOffset ?? row.offset, endOffset: (row.contentOffset ?? row.offset) + row.length }));
  // Even a page containing only cached image metadata must pass the ordinary
  // before/after source-identity and file-version check before it is returned.
  if (selected.length && !ranges.length) ranges.push({ startOffset: 0, endOffset: 0 });
  const buffers = await readHistoryRanges(source, ranges, { limits: sourceLimits, signal });
  let rangeIndex = 0;
  const messages = selected.map(row => {
    const { offset: _offset, contentOffset: _contentOffset, length: _length, textLength: _textLength, mediaProjection, ...message } = row;
    if (mediaProjection) return { ...message, ...mediaProjection };
    let record;
    try { record = JSON.parse(buffers[rangeIndex++].toString('utf8')); }
    catch { throw changed(); }
    const projected = historyMessageProjection(record, source.threadId);
    if (!projected) throw changed();
    const { text, attachmentPaths } = visibleContent(projected.item);
    return { ...message, ...displayedText(text, attachmentPaths) };
  });
  signal.throwIfAborted();
  retain(snapshot);
  const hasMore = selected.length > 0 && start > 0;
  return { source: 'rollout', messages, hasMore, nextCursor: hasMore ? cursor(snapshot, selected[0].offset) : null,
    page: { kind: token ? 'older' : 'recent' } };
}

async function recent({ codexHome, threadId }, signal) {
  const source = await sourceFor(codexHome, threadId, signal);
  const tail = [], maximum = RECENT_BYTES + 1, media = new RecentMediaBoundary();
  let kept = 0, size = 0;
  for await (const chunk of iterateHistoryChunks(source, { limits: sourceLimits, signal })) {
    media.push(chunk); tail.push(chunk); kept += chunk.length; size += chunk.length;
    while (kept > maximum) {
      const remove = Math.min(tail[0].length, kept - maximum);
      if (remove === tail[0].length) tail.shift();
      else tail[0] = tail[0].subarray(remove);
      kept -= remove;
    }
  }
  // Retain one byte before the legacy 4 MiB boundary, then skip the clipped
  // record before decoding UTF-8. Native and fallback IDs remain identical.
  const buffer = Buffer.concat(tail, kept), start = Math.max(0, size - RECENT_BYTES);
  const end = start ? buffer.indexOf(10) : -1;
  const skip = start ? (end < 0 ? buffer.length : end + 1) : 0;
  const offset = size - buffer.length + skip;
  const parsed = parseHistory(buffer.subarray(skip).toString('utf8'), offset, start && buffer[0] !== 10 ? media.before(offset) : null, threadId);
  const candidate = parsed[POCKET_CONTENT];
  if (parsed[RECORDED_TERMINALS]) candidate.recordedCtimeNs = source.ctimeNs;
  parsed[POCKET_CONTENT] = { ...candidate, source: { file: source.file, version: source.contentVersion } };
  const { [POCKET_CONTENT]: privateSource, [RECORDED_TERMINALS]: terminals, ...current } = currentRecordedHistory(codexHome, threadId, parsed);
  return { data: { source: 'rollout', ...current, hasMore: start > 0 || parsed.hasMore,
    runtime: 'unavailable', canSend: false, hint: '历史已载入，连接后可发送。' },
  evidence: { candidate, terminals, file: source.file, version: source.contentVersion } };
}

// Stream/decode work is async, but its per-source indexes and memory budget are
// shared: serialize requests inside this worker as well as bounding the queue.
let active = Promise.resolve();
const jobs = new Map();
parentPort.on('message', request => {
  if (request.kind === 'cancel') {
    jobs.get(request.id)?.abort(new AppError('会话历史读取已取消', 499));
    return;
  }
  const controller = new AbortController();
  jobs.set(request.id, controller);
  active = active.then(async () => {
    try {
      controller.signal.throwIfAborted();
      parentPort.postMessage({ id: request.id, ...(request.kind === 'recent'
        ? await recent(request, controller.signal) : { data: await page(request, controller.signal) }) });
    }
    catch (error) {
      parentPort.postMessage({ id: request.id, error: { status: error instanceof AppError ? error.status : 503,
        message: error instanceof AppError ? error.message : '历史读取暂时不可用，请重试' } });
    }
    finally { jobs.delete(request.id); }
  });
});
