#!/usr/bin/env node
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { isMain } from './is-main.mjs';
import { readPublicBuildAssetPolicy } from './prepare-pages.mjs';
import { isPublicBuildPath } from '../shared/public-build-paths.mjs';
import { defaultClientConfig, normalizeClientConfig, serializeClientConfig } from '../shared/client-config.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
const sources = ['bin/pocket-relay.mjs', 'bin/is-main.mjs', 'bin/prepare-pages.mjs', 'relay/config.mjs', 'relay/server.mjs',
  'relay/static.mjs', 'shared/client-config.mjs', 'shared/html-runtime-policy.mjs', 'shared/relay-policy.mjs', 'shared/public-asset-cache.mjs', 'shared/public-build-paths.mjs'];
export function packageRelay({ directory, dist }) {
  directory = resolve(directory); dist = resolve(dist);
  if (existsSync(directory) || directory === dist || directory.startsWith(dist + '/')) throw new Error('Relay package output already exists or overlaps the build');
  const policy = readPublicBuildAssetPolicy(dist), assets = new Set(policy.paths), files = [];
  if (lstatSync(dist).isSymbolicLink()) throw new Error('Public build root must not be a link');
  const inspect = folder => {
    for (const item of readdirSync(folder)) {
      const path = resolve(folder, item), name = relative(dist, path), stat = lstatSync(path);
      if (stat.isSymbolicLink() || item.startsWith('.') || item === '__MACOSX') throw new Error('Public build contains private or unsupported output');
      if (stat.isDirectory()) {
        if (!['assets', 'icons', 'assets/pdfjs', 'assets/pdfjs/cmaps', 'assets/pdfjs/standard_fonts', 'assets/pdfjs/wasm'].includes(name)) throw new Error('Public build directory is not allowed');
        inspect(path);
      } else if (stat.isFile()) {
        if (['_worker.js', '_routes.json'].includes(name)) continue;
        if (name !== '_headers' && !isPublicBuildPath(name, assets)) throw new Error('Public build contains private or unsupported output');
        files.push(name);
      } else throw new Error('Public build contains a non-regular output');
    }
  };
  inspect(dist);
  // Generic public defaults must match the source template. Prepared profiles
  // must be JSON serialized by the validated public schema, never evaluated.
  if (files.includes('client-config.js')) {
    const client = readFileSync(resolve(dist, 'client-config.js'), 'utf8');
    if (client !== readFileSync(resolve(root, 'public/client-config.js'), 'utf8')) {
      const match = /^globalThis\.POCKET_CLIENT_CONFIG = (\{[^\n]+\});\n?$/.exec(client);
      if (!match) throw new Error('Public client profile output is invalid');
      normalizeClientConfig(JSON.parse(match[1]));
    }
  }
  try {
    mkdirSync(directory, { recursive: true });
    for (const path of sources) { const target = resolve(directory, path); mkdirSync(dirname(target), { recursive: true }); cpSync(resolve(root, path), target); }
    for (const path of files) { const target = resolve(directory, 'public', path); mkdirSync(dirname(target), { recursive: true }); cpSync(resolve(dist, path), target); }
    writeFileSync(resolve(directory, 'public/client-config.js'), serializeClientConfig(defaultClientConfig));
    writeFileSync(resolve(directory, 'package.json'), JSON.stringify({ private: true, type: 'module', engines: { node: '>=26 <27' } }, null, 2) + '\n');
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
  return { directory, sources: sources.length, dependencyInstallationRequired: false, nativeExecutor: false };
}

export function archiveRelayPackage(directory, archive) {
  directory = resolve(directory); archive = resolve(archive);
  if (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory()) throw new Error('Relay archive root must be a real directory');
  const canonicalRoot = realpathSync(directory), canonicalArchive = resolve(realpathSync(dirname(archive)), archive.slice(dirname(archive).length + 1));
  if (existsSync(archive) || canonicalArchive === canonicalRoot || canonicalArchive.startsWith(canonicalRoot + '/')) throw new Error('Relay archive path already exists or overlaps the package');
  const publicRoot = resolve(directory, 'public');
  // This archiver accepts only validated relay packages. A missing manifest
  // never downgrades it into an arbitrary-directory/source archive function.
  const publicPaths = new Set(readPublicBuildAssetPolicy(publicRoot).paths);
  const expected = [];
  const walk = folder => {
    for (const item of readdirSync(folder)) {
      const path = resolve(folder, item), stat = lstatSync(path);
      if (stat.isSymbolicLink() || item.startsWith('._') || item === '__MACOSX') throw new Error('Relay package contains unsupported metadata or links');
      if (stat.isDirectory()) walk(path); else if (stat.isFile()) {
        const name = relative(directory, path);
        if (!(sources.includes(name) || name === 'package.json' || name.startsWith('public/') &&
          (name === 'public/_headers' || isPublicBuildPath(name.slice('public/'.length), publicPaths)))) throw new Error('Relay package contains private or unsupported content');
        expected.push('./' + name);
      } else throw new Error('Relay package contains a non-regular file');
    }
  };
  walk(directory);
  // BSD tar otherwise adds AppleDouble members for macOS extended attributes.
  // This is a per-command setting, never a global environment/config change.
  const metadataFlags = process.platform === 'darwin' ? ['--no-xattrs', '--no-acls', '--no-fflags'] : ['--no-xattrs', '--no-acls'];
  try { execFileSync('tar', ['--format=ustar', ...metadataFlags, '-czf', archive, '-C', directory, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } }); }
  catch (error) { rmSync(archive, { force: true }); throw error; }
  const members = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  const files = members.filter(path => !path.endsWith('/')).sort(); expected.sort();
  if (members.some(path => path.startsWith('/') || path.split('/').some(part => part === '..' || part.startsWith('._') || part === '__MACOSX')) ||
      files.length !== expected.length || files.some((path, index) => path !== expected[index])) throw new Error('Relay archive members do not match the package');
  const raw = gunzipSync(readFileSync(archive)), paxKeys = [];
  for (let offset = 0; offset + 512 <= raw.length;) {
    const size = parseInt(raw.subarray(offset + 124, offset + 136).toString().replace(/\0/g, '').trim() || '0', 8);
    if (!Number.isFinite(size)) throw new Error('Relay archive header is invalid');
    const kind = raw.subarray(offset + 156, offset + 157).toString();
    if (kind === 'x' || kind === 'g') {
      const content = raw.subarray(offset + 512, offset + 512 + size).toString();
      for (const line of content.split('\n')) { const key = /^\d+ ([^=]+)=/.exec(line)?.[1]; if (key) paxKeys.push(key); }
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (paxKeys.length) throw new Error('Relay archive contains unexpected extended metadata');
  return { archive, sha256: createHash('sha256').update(readFileSync(archive)).digest('hex'), fileCount: expected.length,
    appleDoubleMembers: 0, paxKeys, extendedAttributesIncluded: false, ordinaryMtimePreserved: true };
}
if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (![4, 6].includes(args.length) || args[0] !== '--dist' || args[2] !== '--out' || args.length === 6 && args[4] !== '--archive') throw new Error('Use --dist /public-build --out /new-directory [--archive /new-file.tar.gz]');
  const packaged = packageRelay({ dist: args[1], directory: args[3] });
  console.log(JSON.stringify({ ...packaged, ...(args.length === 6 ? archiveRelayPackage(packaged.directory, args[5]) : {}) }));
}
