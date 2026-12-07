import { createHash } from 'node:crypto';
import { userAttachmentEnvelope } from '../shared/user-attachment-envelope.mjs';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const isId = value => typeof value === 'string' && uuid.test(value);
const inputKey = (turn, text) => createHash('sha256').update(turn).update('\0').update(text).digest('hex');

// The visible response and the adjacent native user item have different item IDs.
// The extra UUID is a display hint; only the queue service can verify delivery.
export class RecordedReceiptEchoes {
  constructor(threadId, limit = 4096) {
    this.threadId = threadId;
    this.enabled = isId(threadId);
    this.limit = limit;
    this.inputs = new Map();
    this.clients = new Map();
    this.messageIds = new Map();
  }

  observe(record, row) {
    if (!this.enabled) return;
    const previous = this.previous;
    this.previous = null;
    if (!record) return; // Includes malformed, incomplete and recovered boundary records.
    const p = record.payload;
    if (record.type === 'session_meta' && p?.id !== this.threadId) { this.enabled = false; return; }
    const visible = record.type === 'response_item' && p?.type === 'message' && row?.role === 'user';
    const native = record.type === 'event_msg' && p?.type === 'item_completed' && p.thread_id === this.threadId &&
      p.item?.type === 'UserMessage';
    if (!visible && !native) return;
    // Older pagination can index a whole file. Drop optional hints if their duplicate checks would exceed the budget.
    if (this.inputs.size + this.clients.size + this.messageIds.size >= this.limit) { this.enabled = false; return; }
    const item = visible ? p : p.item, meta = p.internal_chat_message_metadata_passthrough;
    const turn = visible ? row.turnId : p.turn_id;
    if (visible) this.messageIds.set(row.id, (this.messageIds.get(row.id) ?? 0) + 1);
    if (native && isId(item.client_id)) this.clients.set(item.client_id, (this.clients.get(item.client_id) ?? 0) + 1);
    const part = item.content?.[0];
    if (!isId(turn) || !Array.isArray(item.content) || item.content.length !== 1 ||
        part?.type !== (visible ? 'input_text' : 'text') || typeof part.text !== 'string' ||
        !part.text || part.text.length > 16000) return;
    const key = inputKey(turn, part.text);
    const group = this.inputs.get(key) ?? { visible: 0, native: 0 };
    this.inputs.set(key, group);
    if (visible) {
      group.visible++;
      if (p.role === 'user' && p.id === row.id && typeof p.id === 'string' && p.id.startsWith('msg_') &&
          isId(p.id.slice(4)) && turn === meta?.turn_id && Array.isArray(meta.content_item_kinds) && meta.content_item_kinds.length === 1 &&
          meta.content_item_kinds[0] === 'user.text' && Array.isArray(meta.content_item_metadata) && meta.content_item_metadata.length === 1 &&
          meta.content_item_metadata[0]?.provenance?.type === 'user' &&
          Number.isSafeInteger(record.ordinal) && record.ordinal >= 0 && !userAttachmentEnvelope(part.text)) {
        this.previous = { ordinal: record.ordinal, text: part.text, turn, row };
      }
    } else {
      group.native++;
      if (previous && Number.isSafeInteger(record.ordinal) && previous.ordinal + 1 === record.ordinal && previous.turn === turn && previous.text === part.text &&
          isId(item.id) && isId(item.client_id) && (part.text_elements === undefined ||
            Array.isArray(part.text_elements) && !part.text_elements.length)) {
        group.pair = { row: previous.row, client: item.client_id };
      }
    }
  }

  apply() {
    if (!this.enabled) return;
    for (const { visible, native, pair } of this.inputs.values()) {
      if (pair && visible === 1 && native === 1 && this.clients.get(pair.client) === 1 && this.messageIds.get(pair.row.id) === 1)
        pair.row.receiptEchoId = pair.client;
    }
  }
}
