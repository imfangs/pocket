const uuid = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const validTurn = new RegExp(`^${uuid}$`);
const delegation = new RegExp(`^\\s*<codex_delegation>\\s*<source_thread_id>(${uuid})</source_thread_id>\\s*<input>([\\s\\S]*)</input>\\s*</codex_delegation>\\s*$`);

function validQuestion(question) {
  if (typeof question?.title !== 'string' || !question.title.trim() || question.title.length > 8000) return false;
  const options = question.options ?? [];
  return Array.isArray(options) && options.length <= 20 &&
    options.every(option => typeof option === 'string' && option.length <= 2000);
}

function questionText(content, questions) {
  const parts = Array.isArray(content) ? content.filter(p => p?.type === 'Text' && typeof p.text === 'string' &&
    p.phase !== 'analysis' && p.channel !== 'analysis') : [];
  const text = parts.map(p => p.text).join('\n');
  const blocks = questions.map(q => [q.title, ...(q.options ?? []).map(option => '- ' + option)].join('\n'));
  const structured = blocks.join('\n\n');
  if (!text.trim()) return structured;
  if (text.trim() === structured.trim()) return text;

  // Keep the original prose and formatting when every question and choice
  // appears in order. For incomplete text, restore the complete structured
  // block rather than appending a missing choice after a later one.
  const lines = text.split(/\r?\n/);
  const firstTitle = questions[0].title.trim().split(/\r?\n/)[0].trim();
  const start = lines.findIndex(line => line.trim() === firstTitle);
  if (start < 0) return structured;
  const normalize = line => line.trim().replace(/^(?:[-*+•]|\d+[.)])\s+/, '');
  const displayed = lines.slice(start).map(normalize).filter(Boolean);
  const expected = structured.split(/\r?\n/).map(normalize).filter(Boolean);
  if (expected.every((line, index) => line === displayed[index])) return text;
  const intro = lines.slice(0, start).join('\n').trimEnd();
  return intro.trim() ? intro + '\n\n' + structured : structured;
}

function asyncQuestion(record, threadId) {
  const event = record.payload, source = event?.item;
  if (event?.type !== 'item_completed' || source?.type !== 'AgentMessage' || source.delivery !== 'async') return null;
  if (typeof threadId !== 'string' || !validTurn.test(threadId) || event.thread_id !== threadId ||
      !validTurn.test(typeof event.turn_id === 'string' ? event.turn_id : '') ||
      typeof source.id !== 'string' || !source.id.trim() || source.id.length > 512 || /[\x00-\x1f\x7f]/.test(source.id) ||
      (source.phase != null && !['commentary','final','final_answer'].includes(source.phase)) ||
      (source.channel != null && !['commentary','final','final_answer'].includes(source.channel))) return null;
  const questions = source.questions;
  if (!Array.isArray(questions) || !questions.length || !questions.every(validQuestion)) return null;
  return { isQuestion: true, item: { id: source.id, role: 'assistant', phase: source.phase,
    internal_chat_message_metadata_passthrough: { turn_id: event.turn_id },
    content: [{ type: 'output_text', text: questionText(source.content, questions) }] } };
}

// An ordinary response can precede or follow its typed question event. Use
// the native contents, retaining its earliest physical message position for
// existing pagination cursors. Other message IDs and other turns stay distinct.
export function selectHistoryQuestions(rows, atPosition = (_first, question) => question) {
  const questions = new Map();
  const identity = row => JSON.stringify([row.turnId, row.id]);
  for (const row of rows) if (row.isQuestion) {
    const key = identity(row);
    if (!questions.has(key)) questions.set(key, row);
  }
  if (!questions.size) return rows;
  const selected = [];
  for (const row of rows) {
    const key = row.role === 'assistant' && identity(row);
    if (!questions.has(key)) { selected.push(row); continue; }
    const native = questions.get(key);
    if (native) { selected.push(atPosition(row, native)); questions.set(key, null); }
  }
  return selected;
}

export function historyMessageProjection(record, threadId = null) {
  if (record?.type === 'event_msg') return asyncQuestion(record, threadId);
  if (record?.type !== 'response_item') return null;
  const item = record.payload;
  if (item?.type === 'message') return { item, origin: null };
  // Codex emits a new chat's starting request through this one named tool
  // result. Ordinary tool outputs and injected instructions stay invisible.
  if (item?.type !== 'function_call_output' || item.namespace !== 'codex_app' || item.name !== 'create_thread' ||
      typeof item.id !== 'string' || !/^fco_[a-zA-Z0-9_-]{1,128}$/.test(item.id) || typeof item.output !== 'string') return null;
  const turnId = item.internal_chat_message_metadata_passthrough?.turn_id;
  if (!validTurn.test(typeof turnId === 'string' ? turnId : '')) return null;
  const match = delegation.exec(item.output);
  if (!match || !match[2].trim()) return null;
  // This transport does not define nested boundary tags. Reject ambiguity
  // instead of absorbing a second input or sibling runtime block as the Query.
  if (/<\/?(?:codex_delegation|source_thread_id)\b|<\/input\s*>/i.test(match[2])) return null;
  return { origin: 'codex_delegation', item: {
    type: 'message', id: item.id, role: 'user', content: [{ type: 'input_text', text: match[2] }],
    internal_chat_message_metadata_passthrough: { turn_id: turnId, content_item_kinds: ['user.text'] },
  } };
}
