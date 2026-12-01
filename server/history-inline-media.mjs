import { createHash, randomBytes } from 'node:crypto';

// A 20 MiB native image produces about 27 MiB of base64 in each of two JSONL
// records. Keep only structured metadata. These bounds also apply to malformed
// records; content outside supported native image fields keeps its old limit.
export const RECENT_BYTES = 4 * 1024 * 1024;
export const MAX_MEDIA_RECORD = 32 * 1024 * 1024;
// Only cross-chunk records can require special treatment. A pair of valid native
// records may straddle the tail even if neither individual row exceeds four MiB.
export const MEDIA_PROJECTION_THRESHOLD = 64 * 1024;
const MAX_METADATA = 256 * 1024;
const marker = '~pocket-elided-image-' + randomBytes(16).toString('hex') + '~';
const field = /"image_url"[ \t]{0,16}:[ \t]{0,16}"data:image\/(?:png|jpeg|gif|webp);base64,/ig;
const overlap = 96; // Longer than any field prefix accepted above.

class MediaMetadata {
  parts = [];
  carry = '';
  hashes = [];
  length = 0;
  failed = false;
  image = null;

  keep(value) {
    this.length += value.length;
    if (this.length > MAX_METADATA) this.failed = true;
    else if (value) this.parts.push(value);
  }
  write(bytes, final = false) {
    if (this.failed) return;
    // Latin-1 round-trips every byte, including split UTF-8 in the metadata.
    const data = this.carry + bytes.toString('latin1');
    this.carry = '';
    let position = 0;
    while (position < data.length && !this.failed) {
      if (this.image) {
        const quote = data.indexOf('"', position);
        const end = quote < 0 ? data.length : quote;
        const body = data.slice(position, end);
        if (/[^A-Za-z0-9+/=]/.test(body) || (this.image.padding && /[^=]/.test(body))) { this.failed = true; break; }
        const pad = body.indexOf('=');
        if (pad >= 0) {
          if (!/^={1,2}$/.test(body.slice(pad))) { this.failed = true; break; }
          this.image.padding += body.length - pad;
        }
        this.image.hash.update(body, 'latin1'); this.image.length += body.length;
        if (quote < 0) break;
        if (!this.image.length || this.image.length % 4 || this.image.padding > 2) { this.failed = true; break; }
        this.hashes.push(this.image.hash.digest('hex')); this.image = null;
        this.keep('"'); position = quote + 1;
      } else {
        field.lastIndex = position;
        const match = field.exec(data);
        if (!match) {
          const end = final ? data.length : Math.max(position, data.length - overlap);
          this.keep(data.slice(position, end)); this.carry = data.slice(end); break;
        }
        this.keep(data.slice(position, field.lastIndex)); this.keep(marker);
        position = field.lastIndex;
        this.image = { hash:createHash('sha256'), length:0, padding:0 };
      }
    }
  }
  finish() {
    this.write(Buffer.alloc(0), true);
    if (this.failed || this.image || !this.hashes.length) return null;
    let record;
    try { record = JSON.parse(Buffer.from(this.parts.join(''), 'latin1').toString('utf8')); }
    catch { return null; }
    const p = record?.payload;
    const response = record?.type === 'response_item' && p?.type === 'message' && p.role === 'user';
    const canonical = record?.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'UserMessage';
    const content = response ? p.content : canonical ? p.item.content : null;
    if (!Array.isArray(content)) return null;
    const order = []; let imageCount = 0;
    for (const part of content) {
      if (part?.type === (response ? 'input_text' : 'text') && typeof part.text === 'string') {
        order.push(['text',part.text]);
        continue;
      }
      if (part?.type !== (response ? 'input_image' : 'image') || typeof part.image_url !== 'string' || !part.image_url.endsWith(marker)) return null;
      const prefix = part.image_url.slice(0, -marker.length);
      if (!/^data:image\/(?:png|jpeg|gif|webp);base64,$/i.test(prefix)) return null;
      // visibleContent only needs the supported media type; the URL body never leaves the reader.
      part.image_url = prefix;
      order.push(['image',prefix,this.hashes[imageCount++]]);
    }
    if (imageCount !== this.hashes.length || JSON.stringify(record).includes(marker)) return null;
    const metadata = p.internal_chat_message_metadata_passthrough;
    const turnId = response ? metadata?.turn_id : p.turn_id;
    // Keep only what the ordinary visibility/provenance reader needs. Fields
    // unrelated to displaying this user input never enter the projection cache.
    const payload = response ? { type:'message', role:'user', id:p.id, phase:p.phase, channel:p.channel,
      content:content.map(part => part.type === 'input_text' ? { type:part.type, text:part.text } : { type:part.type, image_url:part.image_url }),
      internal_chat_message_metadata_passthrough:{ turn_id:turnId, content_item_kinds:metadata?.content_item_kinds } }
      : { type:'item_completed', turn_id:turnId, item:{type:'UserMessage'} };
    return { json:JSON.stringify({type:record.type,timestamp:record.timestamp,payload}), response, turnId,
      identity:createHash('sha256').update(JSON.stringify(order)).digest('hex') };
  }
}

// Return normal bytes unmodified. Beyond the caller's raw-record ceiling only
// a complete, structurally verified native user-image record may pass.
export class HistoryRecordBuffer {
  constructor(limit, projectAfter = limit) {
    this.limit = limit; this.projectAfter = Math.min(limit, projectAfter); this.parts = []; this.length = 0;
  }
  push(bytes) {
    this.length += bytes.length;
    if (this.length > MAX_MEDIA_RECORD) { this.parts = null; this.media = null; return; }
    if (!this.media && this.length > this.projectAfter) {
      this.media = new MediaMetadata();
      for (const part of this.parts) this.media.write(part);
    }
    this.media?.write(bytes);
    if (this.length <= this.limit) this.parts.push(bytes);
    else this.parts = null;
  }
  get unreadable() { return !this.parts && (!this.media || this.media.failed); }
  finish() {
    const media = this.media?.finish();
    if (media) return { media };
    return this.parts ? { bytes:Buffer.concat(this.parts, this.length) } : null;
  }
}

export function originalBoundaryResponse(clipped, previous) {
  if (!clipped) return null;
  if (clipped.response) return clipped;
  return previous?.response && previous.turnId && previous.turnId === clipped.turnId && previous.identity === clipped.identity
    ? previous : null;
}

// Locate only the real response record clipped by the normal four-MiB tail.
// Native Codex can repeat that same input (including all image bytes) in an
// immediately following UserMessage event. That event is not another chat row.
export class RecentMediaBoundary {
  constructor() {
    this.offset = 0; this.start = 0; this.records = [];
    this.record = new HistoryRecordBuffer(MEDIA_PROJECTION_THRESHOLD);
  }
  push(chunk) {
    // Source chunks are at most 64 KiB. Only records spanning chunk boundaries
    // can exceed the projection threshold. Skip complete short lines between the first
    // and last LF instead of indexing every ordinary record during a tail read.
    const first = chunk.indexOf(10);
    if (first < 0) {
      this.record.push(chunk);
      this.offset += chunk.length;
    } else {
      this.record.push(chunk.subarray(0, first + 1));
      this.offset += first + 1;
      this.endRecord();
      const last = chunk.lastIndexOf(10);
      this.offset += last - first;
      this.start = this.offset;
      const rest = chunk.subarray(last + 1);
      if (rest.length) this.record.push(rest);
      this.offset += rest.length;
    }
    // Only keep the normal tail and the single previous candidate needed if
    // its adjacent canonical row crosses the tail boundary.
    while (this.records.length > 1 && this.records[1].end <= this.offset - RECENT_BYTES) this.records.shift();
  }
  endRecord() {
    if (this.record.length > MEDIA_PROJECTION_THRESHOLD) {
      const media = this.record.finish()?.media;
      if (media) this.records.push({ start:this.start,end:this.offset,...media });
    }
    this.start = this.offset; this.record = new HistoryRecordBuffer(MEDIA_PROJECTION_THRESHOLD);
  }
  before(offset) {
    if (this.record.length) this.endRecord();
    const clipped = this.records.find(row=>row.end === offset);
    return originalBoundaryResponse(clipped, clipped && !clipped.response ? this.records.find(row => row.end === clipped.start) : null);
  }
}
