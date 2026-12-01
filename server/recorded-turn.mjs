// A dated observation of the saved rollout. It carries no execution permissions.
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const actions = new Map([
  ['AgentMessage', 'message'],
  ['CommandExecution', 'command'], ['FileChange', 'file'],
  ['McpToolCall', 'tool'], ['DynamicToolCall', 'tool'], ['WebSearch', 'tool'],
  ['CollabAgentToolCall', 'delegation'], ['SubAgentActivity', 'delegation'],
]);
const terminal = new Set(['completed', 'failed', 'interrupted']);
const publicPhases = new Set(['commentary', 'final', 'final_answer']);
// Private bounded history for exact-turn notification reconciliation. JSON
// responses and the browser only receive the public recordedTurn projection.
export const RECORDED_TERMINALS = Symbol('pocket-recorded-terminals');

function eventTime(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return;
  // Date.parse normalizes some invalid days into the following month.
  const date = new Date(value.slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) return;
  const ms = Date.parse(value);
  if (Number.isSafeInteger(ms) && ms >= 0 && value.slice(11, 13) < '24') return ms;
}

export class RecordedTurnReader {
  constructor(threadId) {
    this.threadId = threadId;
    this.sampledAt = Date.now();
    this.past = new Set();
    this.turns = new Map();
  }

  get value() {
    return this.selected?.status === 'uncertain' ? undefined : this.selected;
  }

  get terminals() {
    if (!this.invalid) return [...this.turns.values()].filter(turn => terminal.has(turn.status)).slice(-16);
  }

  observe(record) {
    const p = record?.payload;
    if (record?.type === 'session_meta' && p?.id !== this.threadId) {
      this.invalid = true;
      this.selected = undefined;
      this.turns.clear();
      return;
    }
    if (this.invalid || record?.type !== 'event_msg' || typeof p?.turn_id !== 'string' ||
        !uuid.test(p.turn_id) || ('thread_id' in p && p.thread_id !== this.threadId)) return;
    const id = p.turn_id, current = this.selected;
    const at = eventTime(record.timestamp);
    if (at === undefined || at <= 0 || at > this.sampledAt) return;
    let status, action;
    switch (p.type) {
      case 'task_started': case 'turn_started':
        status = 'started';
        break;
      case 'turn_aborted':
        status = 'interrupted';
        break;
      case 'task_complete': case 'turn_complete':
        if (p.error != null && (typeof p.error !== 'object' || Array.isArray(p.error))) return;
        status = p.error == null ? 'completed' : 'failed';
        break;
      case 'item_completed':
        if (p.thread_id !== this.threadId || p.item?.phase === 'analysis' || p.item?.channel === 'analysis') return;
        action = actions.get(p.item?.type);
        if (!action) return;
        if (action === 'message' && ((p.item.phase != null && !publicPhases.has(p.item.phase)) ||
            (p.item.channel != null && !publicPhases.has(p.item.channel)) ||
            !Array.isArray(p.item.content) || !p.item.content.some(part =>
              part?.type === 'Text' && typeof part.text === 'string' && /\S/.test(part.text)))) return;
        status = 'activity';
        break;
      default: return;
    }
    const previous = this.turns.get(id) ?? (current?.turnId === id ? current : undefined);
    if (previous && at < previous.at) return;
    const wasEnded = terminal.has(previous?.status);
    if (previous?.status === 'uncertain' && (status !== 'started' || at <= previous.at)) return;
    if (wasEnded) {
      if (status === previous.status) return;
      // A late item can be persisted after the terminal. Its *native item
      // completion* must also be later to prove that activity really resumed.
      if (status === 'activity' && !(Number.isSafeInteger(p.completed_at_ms) &&
          p.completed_at_ms > previous.at && p.completed_at_ms <= at)) return;
      if (status === 'started' && at <= previous.at) return;
      if (terminal.has(status)) status = 'uncertain';
    } else if (previous && status === 'started' && previous.status !== 'uncertain') return;
    const startedAt = status === 'started' ? at : wasEnded ? undefined : previous?.startedAt;
    const next = { turnId: id, status, at, ...(startedAt !== undefined && { startedAt }), ...(action && { action }) };
    this.turns.delete(id);
    this.turns.set(id, next);
    if (this.turns.size > 32) this.turns.delete(this.turns.keys().next().value);
    // The latest display stays on its selected turn even when a different
    // turn's delayed terminal was just positively identified for a watcher.
    if (current && current.turnId !== id) {
      if (status !== 'started' || at < current.at || this.past.has(id)) return;
      this.past.add(current.turnId);
    }
    this.selected = next;
  }
}
