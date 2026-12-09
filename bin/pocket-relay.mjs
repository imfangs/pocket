#!/usr/bin/env node
import { resolve } from 'node:path';
import { isMain } from './is-main.mjs';
import { readRelayConfig } from '../relay/config.mjs';
import { makeRelay } from '../relay/server.mjs';
export async function main(args = process.argv.slice(2)) {
  const command = args.shift() || 'help';
  if (command === 'help') { console.log('Pocket relay: validate | start --config /absolute/private/relay.json'); return; }
  if (!['validate', 'start'].includes(command) || args.length !== 2 || args[0] !== '--config') throw Error('Invalid relay CLI arguments');
  const config = readRelayConfig(resolve(args[1]));
  const relay = makeRelay(config);
  if (command === 'validate') { console.log(JSON.stringify({ ok: true, provider: 'self-hosted', machines: config.client.machines.length, buildId: relay.buildId, nativeExecutor: false })); return; }
  relay.server.listen(config.port, '127.0.0.1', () => console.log(JSON.stringify({ ok: true, provider: 'self-hosted', publicOrigin: config.client.publicOrigin, port: config.port, buildId: relay.buildId })));
  process.on('SIGHUP', () => {
    try {
      const next = relay.reload();
      console.log(JSON.stringify({ ok: true, reloaded: true, buildId: next.buildId }));
    } catch {
      console.error(JSON.stringify({ ok: false, reloaded: false, error: 'Pocket relay static reload failed' }));
    }
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { relay.stop(); });
}
if (isMain(import.meta.url)) main().catch(() => { console.error(JSON.stringify({ ok: false, error: 'Pocket relay configuration or startup failed' })); process.exitCode = 1; });
