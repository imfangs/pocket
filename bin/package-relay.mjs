#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';
import { readPublicBuildAssetPolicy } from './prepare-pages.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
const sources = ['bin/pocket-relay.mjs', 'bin/is-main.mjs', 'bin/prepare-pages.mjs', 'relay/config.mjs', 'relay/server.mjs',
  'relay/static.mjs', 'shared/client-config.mjs', 'shared/html-runtime-policy.mjs', 'shared/relay-policy.mjs', 'shared/public-asset-cache.mjs'];
export function packageRelay({ directory, dist }) {
  directory = resolve(directory); dist = resolve(dist);
  if (existsSync(directory) || directory === dist || directory.startsWith(dist + '/')) throw new Error('Relay package output already exists or overlaps the build');
  readPublicBuildAssetPolicy(dist); mkdirSync(directory, { recursive: true });
  for (const path of sources) { const target = resolve(directory, path); mkdirSync(dirname(target), { recursive: true }); cpSync(resolve(root, path), target); }
  cpSync(dist, resolve(directory, 'public'), { recursive: true });
  // Pages deployment/config artifacts are never a self-host static capability.
  for (const path of ['_worker.js', '_routes.json']) rmSync(resolve(directory, 'public', path), { force: true });
  writeFileSync(resolve(directory, 'package.json'), JSON.stringify({ private: true, type: 'module', engines: { node: '>=26 <27' } }, null, 2) + '\n');
  return { directory, sources: sources.length, dependencyInstallationRequired: false, nativeExecutor: false };
}
if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--dist' || args[2] !== '--out') throw new Error('Use --dist /public-build --out /new-directory');
  console.log(JSON.stringify(packageRelay({ dist: args[1], directory: args[3] })));
}
