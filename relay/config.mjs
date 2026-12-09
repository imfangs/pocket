import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { normalizeClientConfig } from '../shared/client-config.mjs';

const fail = () => { throw new Error('Invalid Pocket relay configuration'); };
export function normalizeRelayConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1 ||
      Object.keys(value).some(key => !['schemaVersion', 'port', 'dist', 'client', 'upstreams'].includes(key)) ||
      !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535 ||
      typeof value.dist !== 'string' || !isAbsolute(value.dist) || /[\0\r\n]/.test(value.dist)) fail();
  const client = normalizeClientConfig(value.client);
  if (!client.publicOrigin || !value.upstreams || typeof value.upstreams !== 'object' || Array.isArray(value.upstreams)) fail();
  const ids = new Set(client.machines.map(machine => machine.id)), upstreams = {};
  if (Object.keys(value.upstreams).length !== ids.size) fail();
  for (const [id, address] of Object.entries(value.upstreams)) {
    if (!ids.has(id) || typeof address !== 'string') fail();
    let url; try { url = new URL(address); } catch { fail(); }
    if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
        !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) fail();
    upstreams[id] = url.origin;
  }
  return Object.freeze({ schemaVersion: 1, port: value.port, dist: value.dist, client,
    upstreams: Object.freeze(upstreams) });
}

export function readRelayConfig(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\0\r\n]/.test(path)) fail();
  const bytes = readFileSync(path); if (bytes.length > 65536) fail();
  let value; try { value = JSON.parse(bytes.toString()); } catch { fail(); }
  const config = normalizeRelayConfig(value), dist = realpathSync(config.dist);
  if (!statSync(dist).isDirectory()) fail();
  return { ...config, dist, distLink: config.dist };
}
