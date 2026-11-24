#!/usr/bin/env node
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

export function archiveRelayPackage(directory, archive) {
  directory = resolve(directory); archive = resolve(archive);
  if (existsSync(archive) || archive === directory || archive.startsWith(directory + '/')) throw new Error('Relay archive path already exists or overlaps the package');
  const expected = [];
  const walk = folder => {
    for (const item of readdirSync(folder)) {
      const path = resolve(folder, item), stat = lstatSync(path);
      if (stat.isSymbolicLink() || item.startsWith('._') || item === '__MACOSX') throw new Error('Relay package contains unsupported metadata or links');
      if (stat.isDirectory()) walk(path); else if (stat.isFile()) expected.push('./' + relative(directory, path)); else throw new Error('Relay package contains a non-regular file');
    }
  };
  walk(directory);
  // BSD tar otherwise adds AppleDouble members for macOS extended attributes.
  // This is a per-command setting, never a global environment/config change.
  execFileSync('tar', ['-czf', archive, '-C', directory, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const members = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  const files = members.filter(path => !path.endsWith('/')).sort(); expected.sort();
  if (members.some(path => path.startsWith('/') || path.split('/').some(part => part === '..' || part.startsWith('._') || part === '__MACOSX')) ||
      files.length !== expected.length || files.some((path, index) => path !== expected[index])) throw new Error('Relay archive members do not match the package');
  return { archive, sha256: createHash('sha256').update(readFileSync(archive)).digest('hex'), fileCount: expected.length, appleDoubleMembers: 0 };
}
if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (![4, 6].includes(args.length) || args[0] !== '--dist' || args[2] !== '--out' || args.length === 6 && args[4] !== '--archive') throw new Error('Use --dist /public-build --out /new-directory [--archive /new-file.tar.gz]');
  const packaged = packageRelay({ dist: args[1], directory: args[3] });
  console.log(JSON.stringify({ ...packaged, ...(args.length === 6 ? archiveRelayPackage(packaged.directory, args[5]) : {}) }));
}
