import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { coreReadFacade } from './core-rpc.mjs';
import { readPersistedHistoryRecent } from './history-pages.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const fault = code => Object.assign(new Error(code), { code });
const canonical = value => Array.isArray(value) ? value.map(canonical) : object(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const fresh = at => Number.isFinite(at) && at <= Date.now() + 100 && Date.now() - at <= 2000;
const settingsFields = ['model', 'modelProvider', 'effort', 'cwd', 'approvalPolicy', 'approvalsReviewer', 'sandboxPolicy', 'activePermissionProfile', 'collaborationMode'];
const safeTurn = uuid;
function turnWindow(result) {
  if (!object(result) || !Array.isArray(result.data) || result.data.some(turn => !safeTurn(turn?.id) ||
      !['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status))) throw fault('turn_unconfirmed');
  return result.data;
}
function currentActiveTurn(turns) {
  const active = turns.filter(turn => turn.status === 'inProgress');
  if (active.length !== 1 || turns[0] !== active[0]) throw fault('turn_unconfirmed');
  return active[0].id;
}
function validPermissions(value) {
  const policy = value.approvalPolicy;
  const granular = object(policy) && object(policy.granular) && Object.keys(policy).length === 1 &&
    ['mcp_elicitations', 'rules', 'sandbox_approval'].every(key => typeof policy.granular[key] === 'boolean') &&
    Object.entries(policy.granular).every(([key, entry]) => ['mcp_elicitations', 'rules', 'sandbox_approval', 'request_permissions', 'skill_approval'].includes(key) && typeof entry === 'boolean');
  const sandbox = value.sandboxPolicy;
  if (!(['never', 'on-request', 'untrusted'].includes(policy) || granular) || !['user', 'auto_review', 'guardian_subagent'].includes(value.approvalsReviewer) ||
      !object(sandbox) || !['dangerFullAccess', 'readOnly', 'workspaceWrite', 'externalSandbox'].includes(sandbox.type)) return false;
  if (Object.hasOwn(sandbox, 'networkAccess') && (sandbox.type === 'externalSandbox'
    ? !['enabled', 'restricted'].includes(sandbox.networkAccess) : typeof sandbox.networkAccess !== 'boolean')) return false;
  if (Object.hasOwn(sandbox, 'writableRoots') && (!Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some(path => typeof path !== 'string' || !isAbsolute(path)))) return false;
  for (const key of ['excludeSlashTmp', 'excludeTmpdirEnvVar']) if (Object.hasOwn(sandbox, key) && typeof sandbox[key] !== 'boolean') return false;
  const profile = value.activePermissionProfile, collaboration = value.collaborationMode;
  if (profile !== null && (!object(profile) || typeof profile.id !== 'string' || !profile.id ||
      Object.hasOwn(profile, 'extends') && profile.extends !== null && typeof profile.extends !== 'string')) return false;
  if (collaboration !== null && (!object(collaboration) || !['default', 'plan'].includes(collaboration.mode) || !object(collaboration.settings) ||
      typeof collaboration.settings.model !== 'string' || !collaboration.settings.model)) return false;
  return true;
}

/** Inactive by default. Production must provide live original-App and settings proofs. */
export class OriginalCoreAdapter {
  constructor({ rpc, verifyOwner, readSettings, verifyInheritance, ledger, readHistory = readPersistedHistoryRecent }) {
    Object.assign(this, { rpc, verifyOwner, readSettings, verifyInheritance, ledger, readHistory });
    this.reader = coreReadFacade(rpc);
    this.sending = new Set();
  }
  async owner(threadId, codexHome, signal) {
    if (typeof this.verifyOwner !== 'function') throw fault('original_core_unverified');
    signal?.throwIfAborted();
    const initialized = await this.rpc.initialize();
    signal?.throwIfAborted();
    const proof = await this.verifyOwner({ rpc: this.reader, initialized, threadId, signal });
    if (!object(proof) || proof.verified !== true || !fresh(proof.verifiedAt) || proof.desktopAttached !== true ||
        proof.socketPath !== this.rpc.socketPath || proof.socketIdentity !== this.rpc.socketIdentity || proof.rpcEpoch !== this.rpc.epoch ||
        proof.codexHome !== codexHome || initialized.codexHome !== codexHome || proof.userAgent !== initialized.userAgent ||
        ![proof.peerPid, proof.appPid].every(id => Number.isSafeInteger(id) && id > 0) ||
        proof.peerUid !== process.getuid?.() || proof.appUid !== process.getuid?.() ||
        ![proof.peerStartedAt, proof.appStartedAt, proof.desktopConnectionId, proof.appVersion].every(value => typeof value === 'string' && value.length > 0) ||
        !Array.isArray(proof.desktopLoadedThreadIds) || !proof.desktopLoadedThreadIds.includes(threadId)) throw fault('original_core_unverified');
    const { verifiedAt, desktopLoadedThreadIds, ...binding } = proof;
    return { proof, fingerprint: digest(binding) };
  }
  async loaded(threadId, signal) {
    let cursor; const seen = new Set();
    for (let page = 0; page < 16; page++) {
      const result = await this.rpc.request('thread/loaded/list', { limit: 100, ...(cursor ? { cursor } : {}) }, { signal });
      if (!object(result) || !Array.isArray(result.data) || result.data.some(id => typeof id !== 'string')) throw fault('core_protocol_error');
      if (result.data.includes(threadId)) return;
      if (!result.nextCursor) throw fault('original_thread_not_loaded');
      if (typeof result.nextCursor !== 'string' || seen.has(result.nextCursor)) throw fault('core_read_incomplete');
      seen.add(result.nextCursor); cursor = result.nextCursor;
    }
    throw fault('core_read_incomplete');
  }
  async snapshot(payload, { settings = false, signal } = {}) {
    const owner = await this.owner(payload.threadId, payload.codexHome, signal);
    signal?.throwIfAborted();
    await this.loaded(payload.threadId, signal);
    const result = await this.rpc.request('thread/read', { threadId: payload.threadId, includeTurns: false }, { signal });
    const thread = result?.thread;
    if (!object(thread) || thread.id !== payload.threadId || typeof thread.sessionId !== 'string' || !thread.sessionId ||
        !object(thread.status) || !['idle', 'active', 'systemError'].includes(thread.status.type) ||
        typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd)) throw fault('original_thread_not_loaded');
    let settingsProof, inheritance;
    if (settings) {
      if (typeof this.readSettings === 'function') settingsProof = await this.readSettings({ rpc: this.reader, thread, binding: owner.proof, signal });
      if (!settingsProof && typeof this.verifyInheritance === 'function') {
        signal?.throwIfAborted();
        inheritance = await this.verifyInheritance({ rpc: this.reader, thread, binding: owner.proof, signal });
        if (!object(inheritance) || inheritance.threadId !== payload.threadId || inheritance.binding !== owner.proof.desktopConnectionId ||
            inheritance.source !== 'official-minimal-no-overrides-inheritance' || !fresh(inheritance.observedAt) ||
            !/^[a-f0-9]{64}$/.test(inheritance.sourceReceiptSha256 || '') || !/^[a-f0-9]{64}$/.test(owner.proof.coreExecutableSha256 || '') ||
            inheritance.coreExecutableSha256 !== owner.proof.coreExecutableSha256 ||
            ['originalActorMatched', 'noOverridesWireProven', 'modelCwdPermissionsInherited', 'collaborationModePreserved', 'goalPreserved', 'approvalRoutingPreserved']
              .some(key => inheritance[key] !== true)) throw fault('core_settings_unverified');
      } else {
      if (!object(settingsProof) || settingsProof.threadId !== payload.threadId || settingsProof.source !== 'official-thread-settings' ||
          !fresh(settingsProof.observedAt) || settingsProof.binding !== owner.proof.desktopConnectionId || !object(settingsProof.settings) ||
          settingsProof.rpcEpoch !== this.rpc.epoch ||
          !['fresh-original-app-settings', 'continuous-core-settings-notification'].includes(settingsProof.observationKind) ||
          settingsProof.observationKind === 'continuous-core-settings-notification' &&
            (settingsProof.streamContinuous !== true || !Number.isFinite(settingsProof.sourceNotificationAt) || settingsProof.sourceNotificationAt > settingsProof.observedAt) ||
          settingsFields.some(key => !Object.hasOwn(settingsProof.settings, key) || settingsProof.settings[key] === undefined) ||
          !validPermissions(settingsProof.settings)) throw fault('core_settings_unverified');
      const value = settingsProof.settings;
      if (typeof value.model !== 'string' || !value.model || value.model !== thread.model || value.modelProvider !== thread.modelProvider ||
          value.effort !== thread.reasoningEffort || value.cwd !== thread.cwd) throw fault('core_settings_unverified');
      if (value.approvalPolicy !== 'never' && settingsProof.originalApprovalRoutingVerified !== true) throw fault('core_approval_routing_unverified');
      }
    }
    const rechecked = await this.owner(payload.threadId, payload.codexHome);
    if (rechecked.fingerprint !== owner.fingerprint) throw fault('original_core_changed');
    return { thread, owner, settings: settingsProof?.settings,
      fingerprint: digest({ owner: owner.fingerprint, thread: { id: thread.id, sessionId: thread.sessionId, cwd: thread.cwd,
        model: thread.model, modelProvider: thread.modelProvider, reasoningEffort: thread.reasoningEffort }, settings: settingsProof?.settings,
        inheritance: inheritance ? { ...inheritance, observedAt: undefined } : undefined }) };
  }
  async items(threadId, { maxPages = 2 } = {}) {
    const items = []; let cursor; const seen = new Set();
    for (let page = 0; page < maxPages; page++) {
      const result = await this.rpc.request('thread/items/list', { threadId, limit: 100, sortDirection: 'desc', ...(cursor ? { cursor } : {}) });
      if (!object(result) || !Array.isArray(result.data) || result.data.length > 100) throw fault('core_protocol_error');
      for (const row of result.data) {
        if (!object(row) || !safeTurn(row.turnId) || !object(row.item) || typeof row.item.id !== 'string') throw fault('core_protocol_error');
        items.push(row);
      }
      if (!result.nextCursor) return { rows: items, complete: true };
      if (typeof result.nextCursor !== 'string' || seen.has(result.nextCursor)) throw fault('core_read_incomplete');
      seen.add(result.nextCursor); cursor = result.nextCursor;
    }
    return { rows: items, complete: false };
  }
  messages(threadId, { rows, complete }) {
    const echoCounts = new Map();
    for (const { item } of rows) if (item.type === 'userMessage' && typeof item.clientId === 'string') echoCounts.set(item.clientId, (echoCounts.get(item.clientId) || 0) + 1);
    return rows.slice().reverse().flatMap(({ item, turnId }) => {
      if (item.type === 'userMessage' && Array.isArray(item.content)) {
        const text = item.content.filter(input => input.type === 'text' && typeof input.text === 'string').map(input => input.text).join('\n');
        const attempt = typeof item.clientId === 'string' ? this.ledger?.lookup(item.clientId) : null;
        const exactInput = item.content.every(input => input.type === 'text' && typeof input.text === 'string') &&
          digest(item.content) === digest([{ type: 'text', text, text_elements: [] }]);
        // A short reading window cannot prove that an unknown UUID is unique
        // in older history. A durable native turn acknowledgment can.
        const correlated = this.ledger?.durable === true && exactInput && echoCounts.get(item.clientId) === 1 &&
          attempt?.identity.threadId === threadId && (attempt.identity.fingerprint === digest({ text }) ||
            attempt.identity.fingerprint === digest({ text, expectedTurnId: turnId })) &&
          (attempt.turnId ? attempt.turnId === turnId : complete);
        return text ? [{ id: item.id, turnId, role: 'user', text, ...(correlated ? { clientMessageId: item.clientId } : {}) }] : [];
      }
      return item.type === 'agentMessage' && item.phase !== 'analysis' && item.channel !== 'analysis' && typeof item.text === 'string' && item.text
        ? [{ id: item.id, turnId, role: 'assistant', text: item.text, phase: item.phase }] : [];
    });
  }
  async displayHistory(payload, window) {
    const native = this.messages(payload.threadId, window);
    let saved;
    try { saved = await this.readHistory(payload.codexHome, payload.threadId); }
    catch { /* Saved reading availability never changes execution authority. */ }
    if (object(saved) && Array.isArray(saved.messages) && saved.messages.length) {
      // Keep the established rich projection, stable IDs and signed rollout
      // pagination. Saved text/metadata itself never grants a send receipt.
      const countIds = messages => messages.reduce((counts, message) => counts.set(message.id, (counts.get(message.id) || 0) + 1), new Map());
      const savedCounts = countIds(saved.messages), nativeCounts = countIds(native), byId = new Map(native.map(message => [message.id, message]));
      const shared = (reading, current) => current && reading.id === current.id && reading.role === current.role &&
        reading.turnId === current.turnId && savedCounts.get(reading.id) === 1 && nativeCounts.get(current.id) === 1;
      const messages = saved.messages.map(message => {
        const { clientMessageId: ignored, ...reading } = message;
        const current = byId.get(reading.id);
        if (!shared(reading, current)) return reading;
        if (reading.role === 'user') return !reading.truncated && reading.text === current.text && current.clientMessageId
          ? { ...reading, clientMessageId: current.clientMessageId } : reading;
        // A slower native read must not shorten a newer persisted reply.
        return current.text.startsWith(reading.text) ? { ...reading, text: current.text, phase: current.phase ?? reading.phase } : reading;
      });
      const savedIndices = new Map(saved.messages.map((message, index) => [message.id, index]));
      const anchors = native.flatMap((message, index) => {
        const savedIndex = savedIndices.get(message.id);
        return savedIndex !== undefined && shared(saved.messages[savedIndex], message) ? [{ index, savedIndex }] : [];
      });
      // Only exact, monotonically ordered shared IDs establish a new tail.
      // Similar text (notably repeated "continue") cannot guess its position.
      const anchor = anchors.at(-1);
      if (anchor?.savedIndex === saved.messages.length - 1 && anchors.every((entry, index) => !index || entry.savedIndex > anchors[index - 1].savedIndex)) {
        const tail = native.slice(anchor.index + 1);
        if (tail.every(message => !savedCounts.has(message.id) && nativeCounts.get(message.id) === 1)) messages.push(...tail);
      }
      return { ...saved, ...this.boundMessages(messages, saved.hasMore === true) };
    }
    return this.boundMessages(native, !window.complete);
  }
  boundMessages(reading, hasMore) {
    let budget = 160000, clipped = reading.length > 80;
    const messages = reading.slice(-80).reverse().map(message => {
      const capped = message.text.slice(0, 24000), text = capped.slice(0, budget); budget -= text.length;
      clipped ||= text.length < capped.length;
      const { clientMessageId, ...display } = message;
      const truncated = !!message.truncated || text.length < message.text.length;
      return { ...display, text, ...(truncated ? { truncated: true } : {}),
        ...(clientMessageId && !truncated ? { clientMessageId } : {}) };
    }).filter(message => message.text || ['images', 'files', 'attachments', 'attachmentPaths']
      .some(key => Array.isArray(message[key]) && message[key].length)).reverse();
    return { messages, hasMore: hasMore || clipped };
  }
  writable(thread) {
    return typeof thread.model === 'string' && !!thread.model && typeof thread.modelProvider === 'string' && !!thread.modelProvider &&
      Object.hasOwn(thread, 'reasoningEffort') && thread.canAcceptDirectInput === true && thread.ephemeral === false &&
      thread.parentThreadId == null && thread.attachedToThreadId == null &&
      !(typeof thread.source === 'string' && /subagent/i.test(thread.source) || object(thread.source) && Object.keys(thread.source).some(key => /subagent/i.test(key)) || /subagent/i.test(thread.threadSource || '')) &&
      ['idle', 'active'].includes(thread.status.type) &&
      (thread.status.type !== 'active' || Array.isArray(thread.status.activeFlags) && thread.status.activeFlags.length === 0);
  }
  async activeTurn(threadId, codexHome, signal) {
    const { thread } = await this.snapshot({ threadId, codexHome }, { settings: true, signal });
    if (!this.writable(thread) || thread.status.type !== 'active') return null;
    const result = await this.rpc.request('thread/turns/list', { threadId, limit: 10, sortDirection: 'desc' }, { signal });
    return currentActiveTurn(turnWindow(result));
  }
  echo(rows, payload) {
    const matches = rows.filter(({ item }) => item.type === 'userMessage' && item.clientId === payload.requestId);
    if (matches.length > 1) throw fault('core_receipt_conflict');
    for (const { item, turnId } of matches) {
      const expected = [{ type: 'text', text: payload.text, text_elements: [] }];
      if (!Array.isArray(item.content) || digest(item.content) !== digest(expected)) throw fault('request_identity_mismatch');
      return turnId;
    }
    return null;
  }
  async statuses(payload, { signal } = {}) {
    const allowed = new Set((payload.threadIds || []).filter(uuid));
    const excluded = new Set(payload.excludedThreadIds || []);
    const ids = [...new Set([...(payload.priorityThreadIds || []), ...allowed])].filter(id => allowed.has(id) && !excluded.has(id)).slice(0, 32);
    const states = []; let verified = false;
    for (const id of ids) {
      if (signal?.aborted) break;
      try {
        const { thread } = await this.snapshot({ threadId: id, codexHome: payload.codexHome }); verified = true;
        const flags = thread.status.activeFlags || [];
        const status = thread.status.type === 'idle' ? 'idle' : thread.status.type === 'active'
          ? flags.includes('waitingOnApproval') ? 'waiting_approval' : flags.includes('waitingOnUserInput') ? 'waiting_input' : 'running' : 'unknown';
        states.push({ threadId: id, status, checkedAt: Date.now(), statusSource: 'desktop' });
      } catch { states.push({ threadId: id, status: 'unknown', checkedAt: Date.now() }); }
    }
    return { available: verified, checkedAt: Date.now(), states: verified ? states : [] };
  }
  async request(payload) {
    let dispatched = false, knownAttempt = false;
    try {
      if (!object(payload) || !uuid(payload.threadId) || typeof payload.codexHome !== 'string' || !isAbsolute(payload.codexHome) ||
          !['history', 'send'].includes(payload.operation)) throw fault('core_operation_unsupported');
      if (Object.keys(payload).some(key => !['operation', 'threadId', 'codexHome', 'ownerLookupTimeoutMs', 'requestId', 'text', 'delivery', 'resumeAfterTurnId', 'attachments', 'expectedTurnId'].includes(key))) throw fault('core_operation_unsupported');
      if (payload.expectedTurnId !== undefined && (payload.operation !== 'send' || payload.delivery !== 'now' || !safeTurn(payload.expectedTurnId))) throw fault('invalid_delivery');
      if (payload.operation === 'send' && (!uuid(payload.requestId) || typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 16000)) throw fault('invalid_message');
      if (payload.delivery !== undefined && !['now', 'auto-now', 'auto', 'resume'].includes(payload.delivery)) throw fault('invalid_delivery');
      if (payload.attachments?.length) throw fault('core_attachments_unsupported');
      const identity = payload.operation === 'send' ? { threadId: payload.threadId, fingerprint: digest({
        text: payload.text, ...(payload.expectedTurnId && { expectedTurnId: payload.expectedTurnId }),
      }) } : null;
      const existing = payload.operation === 'send' ? this.ledger?.lookup(payload.requestId) : null;
      if (existing && digest(existing.identity) !== digest(identity)) throw fault('request_identity_mismatch');
      knownAttempt = !!existing;
      if (existing?.turnId) {
        if (payload.expectedTurnId && existing.turnId !== payload.expectedTurnId) throw fault('core_receipt_conflict');
        return { ok: true, status: 'accepted', turnId: existing.turnId };
      }
      if (payload.operation === 'send' && !existing && this.ledger?.blocked?.(payload.requestId))
        return { ok: false, sent: null, code: 'dispatch_unknown' };
      const first = await this.snapshot(payload, { settings: payload.operation === 'send' && !existing });
      const window = await this.items(payload.threadId, { maxPages: existing ? 16 : 2 });
      const rows = window.rows;
      if (payload.operation === 'history') {
        const display = await this.displayHistory(payload, window);
        const after = await this.snapshot(payload);
        if (after.owner.fingerprint !== first.owner.fingerprint) throw fault('original_core_changed');
        const turns = turnWindow(await this.rpc.request('thread/turns/list', { threadId: payload.threadId, limit: 10, sortDirection: 'desc' }));
        const latest = turns[0];
        let canSend = false, activeTurnId = null;
        try {
          const proven = await this.snapshot(payload, { settings: true });
          if (proven.owner.fingerprint === after.owner.fingerprint && proven.thread.sessionId === after.thread.sessionId &&
              proven.thread.status.type === after.thread.status.type && this.writable(proven.thread)) {
            if (proven.thread.status.type === 'active') activeTurnId = currentActiveTurn(turns);
            canSend = activeTurnId !== null || !turns.some(turn => turn.status === 'inProgress');
          }
        } catch { /* The history remains readable when the writable turn cannot be verified. */ }
        return { ...display, ok: true, source: 'desktop', resumeState: 'resumed', runtime: after.thread.status.type, checkedAt: Date.now(),
          activeTurnId, canSend, canAttemptSend: canSend, canStop: false, canCompact: false, canAttemptCompact: false,
          queueReady: canSend && after.thread.status.type === 'idle' && (!latest || latest.status === 'completed'),
          ...(latest ? { latestTurnId: latest.id, latestTurnStatus: latest.status } : {}),
          hint: canSend ? '消息会提交至原桌面会话，沿用原模型与权限。' : '原桌面状态已读取；发送需要额外核验原 Core 和会话权限。' };
      }
      if (!this.ledger?.durable || typeof this.ledger.claim !== 'function') throw fault('core_receipt_ledger_unverified');
      const echoed = this.echo(rows, payload);
      if (echoed && payload.expectedTurnId && echoed !== payload.expectedTurnId) throw fault('core_receipt_conflict');
      if (existing && echoed && window.complete) {
        const after = await this.snapshot(payload);
        if (after.owner.fingerprint !== first.owner.fingerprint || after.thread.sessionId !== first.thread.sessionId) throw fault('original_core_changed');
        this.ledger.accepted(payload.requestId, echoed);
        return { ok: true, status: 'accepted', turnId: echoed };
      }
      if (existing) return { ok: false, sent: null, code: 'dispatch_unknown' };
      if (echoed) throw fault('core_receipt_conflict');
      if (!this.writable(first.thread)) throw fault('thread_not_ready');
      const second = await this.snapshot(payload, { settings: true });
      if (second.fingerprint !== first.fingerprint || !this.writable(second.thread) || second.thread.status.type !== first.thread.status.type) throw fault('thread_changed');
      const turns = turnWindow(await this.rpc.request('thread/turns/list', { threadId: payload.threadId, limit: 10, sortDirection: 'desc' }));
      const latest = turns[0];
      const activeRuntime = second.thread.status.type === 'active';
      if (activeRuntime ? !latest || latest.status !== 'inProgress' : turns.some(turn => turn.status === 'inProgress')) throw fault('thread_changed');
      if (activeRuntime && !['now', 'auto-now'].includes(payload.delivery)) throw fault('thread_active');
      if (['auto', 'auto-now'].includes(payload.delivery) && !activeRuntime && latest && latest.status !== 'completed') throw fault('thread_not_ready');
      if (payload.delivery === 'resume' && (activeRuntime || !latest || latest.id !== payload.resumeAfterTurnId || latest.status !== 'interrupted')) throw fault('thread_changed');
      const activeTurn = activeRuntime ? currentActiveTurn(turns) : null;
      if (payload.expectedTurnId && activeTurn !== payload.expectedTurnId) throw fault('thread_changed');
      if (this.sending.has(payload.threadId)) throw fault('dispatch_busy');
      if (!this.ledger.claim(payload.requestId, identity)) return { ok: false, sent: null, code: 'dispatch_unknown' };
      this.sending.add(payload.threadId); dispatched = true;
      try {
        const params = { threadId: payload.threadId, input: [{ type: 'text', text: payload.text, text_elements: [] }], clientUserMessageId: payload.requestId,
          ...(activeTurn ? { expectedTurnId: activeTurn } : {}) };
        const result = await this.rpc.request(activeTurn ? 'turn/steer' : 'turn/start', params, { timeoutMs: 45000 });
        const turnId = activeTurn ? result?.turnId : result?.turn?.id;
        if (!safeTurn(turnId) || activeTurn && turnId !== activeTurn) throw fault('core_protocol_error');
        const after = await this.snapshot(payload, { settings: true });
        if (after.fingerprint !== second.fingerprint) throw fault('thread_changed_after_dispatch');
        this.ledger.accepted(payload.requestId, turnId);
        return { ok: true, status: 'accepted', turnId };
      } finally { this.sending.delete(payload.threadId); }
    } catch (error) {
      return { ok: false, sent: dispatched || knownAttempt ? null : false, code: dispatched || knownAttempt ? 'dispatch_unknown' : error.code || 'original_core_unavailable',
        connectionReason: 'desktop_disconnected' };
    }
  }
}
