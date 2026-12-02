import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { CoreRpc, coreReadFacade } from './core-rpc.mjs';
import { CoreAttempts } from './core-attempts.mjs';
import { OriginalCoreAdapter } from './original-core.mjs';

const bridges = new WeakMap();
const unavailable = () => ({ ok: false, sent: false, code: 'original_core_unverified', connectionReason: 'desktop_disconnected' });

/** Owner-reviewed private proof code; no browser input can choose this module. */
async function productionProvider(configuration, rpc, codexHome) {
  const path = configuration.proofModule;
  if (typeof path !== 'string' || !isAbsolute(path) || realpathSync(path) !== path || !/^[a-f0-9]{64}$/.test(configuration.proofModuleSha256 || '')) throw Error('original_core_unverified');
  const info = lstatSync(path);
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077) throw Error('original_core_unverified');
  const source = readFileSync(path);
  if (createHash('sha256').update(source).digest('hex') !== configuration.proofModuleSha256) throw Error('original_core_unverified');
  // Import exactly the bytes checked above. Self-contained providers may import
  // Node built-ins; this avoids a hash-check/file-import replacement race.
  const module = await import('data:text/javascript;base64,' + source.toString('base64'));
  if (module.kind !== 'original-core-proof-provider-v1' || module.mode !== 'production' || typeof module.createProofProvider !== 'function') throw Error('original_core_unverified');
  const reader = coreReadFacade(rpc);
  return module.createProofProvider({ rpc: reader, codexHome });
}

/** Explicit opt-in only. Missing/invalid proof never falls back to another executor. */
export function createCoreControl({ store, codexHome, config, providerFactory = productionProvider }) {
  if (config.transport === undefined || config.transport === 'legacy-ipc') return null;
  if (config.transport !== 'original-core') throw Error('Unsupported desktop transport');
  if (bridges.has(store)) return bridges.get(store);
  const value = config.originalCore;
  const configured = value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => ['socketPath', 'proofModule', 'proofModuleSha256'].includes(key)) &&
    typeof value.socketPath === 'string' && isAbsolute(value.socketPath) &&
    (providerFactory !== productionProvider || typeof value.proofModule === 'string' && isAbsolute(value.proofModule) &&
      /^[a-f0-9]{64}$/.test(value.proofModuleSha256 || ''));
  let rpc, adapter, pending, provider, stopped = false;
  const get = () => {
    if (stopped) return Promise.reject(Error('original_core_unverified'));
    if (!pending || rpc?.closed) {
      provider?.dispose?.(); rpc?.close(); adapter = null;
      pending = (async () => {
      if (!configured) throw Error('original_core_unverified');
      rpc = new CoreRpc(value.socketPath);
      provider = await providerFactory(value, rpc, codexHome);
      adapter = new OriginalCoreAdapter({ rpc, ...provider, ledger: new CoreAttempts(store.db) });
      return adapter;
      })().catch(error => { pending = null; throw error; });
    }
    return pending;
  };
  const bridge = {
    modern: true,
    ...(configured && { async activeTurn(threadId, signal) {
      try { return await (await get()).activeTurn(threadId, codexHome, signal); } catch { return null; }
    } }),
    async request(payload) { try { return await (await get()).request(payload); } catch { return unavailable(); } },
    async readStatuses(payload, options) {
      try { return await (await get()).statuses(payload, options); }
      catch { return { available: false, checkedAt: Date.now(), states: [] }; }
    },
    close() { stopped = true; provider?.dispose?.(); rpc?.close(); },
  };
  bridges.set(store, bridge); return bridge;
}
