import WebSocket from 'ws';
import net from 'node:net';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';

const methods = new Set(['initialize', 'thread/loaded/list', 'thread/read', 'thread/turns/list', 'thread/items/list', 'turn/start', 'turn/steer']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fault = code => Object.assign(new Error(code), { code });
const readMethods = new Set(['thread/loaded/list', 'thread/read', 'thread/turns/list', 'thread/items/list']);

export function coreReadFacade(rpc) {
  return Object.freeze({ socketPath: rpc.socketPath, get socketIdentity() { return rpc.socketIdentity; },
    get epoch() { return rpc.epoch; }, get closed() { return rpc.closed; },
    request(method, params, options) { if (!readMethods.has(method)) throw fault('core_proof_mutation_forbidden'); return rpc.request(method, params, options); },
    onNotification: listener => rpc.onNotification?.(listener) || (() => {}) });
}

export function existingCoreSocket(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || realpathSync(path) !== path) throw fault('core_socket_unverified');
  const socket = lstatSync(path), parent = lstatSync(dirname(path));
  if (!socket.isSocket() || socket.uid !== process.getuid?.() || socket.mode & 0o077 ||
      !parent.isDirectory() || parent.uid !== process.getuid?.() || parent.mode & 0o022) throw fault('core_socket_unverified');
  return `${socket.dev}:${socket.ino}:${socket.uid}`;
}

/** A client of an existing official UNIX WebSocket. This module creates no listener. */
export class CoreRpc {
  constructor(socketPath, { timeoutMs = 16000, maxPayload = 64 * 1024 * 1024 } = {}) {
    this.socketPath = socketPath; this.timeoutMs = timeoutMs; this.maxPayload = maxPayload;
    this.pending = new Map(); this.listeners = new Set(); this.sequence = 0; this.closed = false;
    this.serverRequests = new Map();
    this.epoch = randomUUID();
  }
  async initialize() {
    if (!this.initializing) this.initializing = this.start().catch(error => { this.fail(error); throw error; });
    return this.initializing;
  }
  async start() {
    this.socketIdentity = existingCoreSocket(this.socketPath);
    const ws = new WebSocket('ws://localhost/rpc', {
      perMessageDeflate: false, maxPayload: this.maxPayload, followRedirects: false,
      handshakeTimeout: this.timeoutMs,
      createConnection: () => {
        if (existingCoreSocket(this.socketPath) !== this.socketIdentity) throw fault('core_socket_changed');
        return net.createConnection({ path: this.socketPath });
      },
    });
    this.ws = ws;
    ws.on('message', (raw, binary) => this.receive(raw, binary));
    ws.on('close', () => this.fail(fault('core_disconnected')));
    ws.on('error', () => this.fail(fault('core_disconnected')));
    await new Promise((resolve, reject) => {
      ws.once('open', resolve); ws.once('error', () => reject(fault('core_disconnected')));
      ws.once('close', () => reject(fault('core_disconnected')));
    });
    if (existingCoreSocket(this.socketPath) !== this.socketIdentity) { this.close(); throw fault('core_socket_changed'); }
    const result = await this.request('initialize', { clientInfo: { name: 'pocket', title: 'Pocket', version: '0.1.0-alpha.1' },
      capabilities: { experimentalApi: true } });
    if (!object(result) || typeof result.codexHome !== 'string' || !isAbsolute(result.codexHome) ||
        typeof result.userAgent !== 'string' || !result.userAgent || result.platformFamily !== 'unix') {
      this.close(); throw fault('core_protocol_error');
    }
    this.ws.send(JSON.stringify({ method: 'initialized' }));
    return result;
  }
  receive(raw, binary) {
    let message;
    try { if (binary) throw fault('core_protocol_error'); message = JSON.parse(raw.toString()); }
    catch { this.fail(fault('core_protocol_error')); this.ws?.terminate(); return; }
    if (!object(message)) { this.fail(fault('core_protocol_error')); this.ws?.terminate(); return; }
    if (typeof message.method === 'string' && Object.hasOwn(message, 'id')) {
      // The server-request namespace is independent of our outbound IDs.
      // Observe privately; never send a default decision or impersonate the GUI.
      if (!object(message.params) || !['string', 'number'].includes(typeof message.id) || this.serverRequests.size >= 128) {
        this.fail(fault('core_protocol_error')); this.ws?.terminate(); return;
      }
      this.serverRequests.set(`${typeof message.id}:${message.id}`, message);
      for (const listener of this.listeners) { try { listener(message.method, message.params, message.id); } catch { /* Observation only. */ } }
      return;
    }
    if (Object.hasOwn(message, 'id')) {
      const request = this.pending.get(message.id);
      if (!request) return; // A timed-out response never becomes an outbound echo.
      if (Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) {
        request.reject(fault('core_protocol_error')); return;
      }
      if (Object.hasOwn(message, 'error')) request.reject(fault('core_rpc_rejected'));
      else request.resolve(message.result);
    } else if (typeof message.method === 'string' && object(message.params)) {
      for (const listener of this.listeners) { try { listener(message.method, message.params); } catch { /* No observer controls RPC execution. */ } }
    }
  }
  request(method, params, { signal, timeoutMs = this.timeoutMs } = {}) {
    if (!methods.has(method)) return Promise.reject(fault('core_method_unsupported'));
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(fault('core_disconnected'));
    if (signal?.aborted) return Promise.reject(fault('core_cancelled'));
    if (!Number.isSafeInteger(++this.sequence) || this.pending.size >= 64) return Promise.reject(fault('core_request_limit'));
    const id = this.sequence;
    return new Promise((resolve, reject) => {
      const finish = (callback, value) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.pending.delete(id); callback(value); };
      const abort = () => finish(reject, fault('core_cancelled'));
      const timer = setTimeout(() => finish(reject, fault('core_timeout')), timeoutMs); timer.unref();
      this.pending.set(id, { resolve: value => finish(resolve, value), reject: error => finish(reject, error) });
      signal?.addEventListener('abort', abort, { once: true });
      try { this.ws.send(JSON.stringify({ id, method, params }), error => { if (error) this.pending.get(id)?.reject(fault('core_disconnected')); }); }
      catch { this.pending.get(id)?.reject(fault('core_disconnected')); }
    });
  }
  onNotification(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  fail(error) { this.closed = true; for (const request of [...this.pending.values()]) request.reject(error); }
  close() { this.fail(fault('core_disconnected')); this.listeners.clear(); this.serverRequests.clear(); this.ws?.terminate(); }
}
