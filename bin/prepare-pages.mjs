import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultClientConfig, normalizeClientConfig, serializeClientConfig } from "../shared/client-config.mjs";
import { isMain } from './is-main.mjs';
import { htmlPreviewShellPath, htmlPreviewShellAlias, interactiveHtmlPolicy } from '../shared/html-runtime-policy.mjs';
const hashedAsset = /^\/assets\/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css)$/;
const securityHeader = /^(?:content-security-policy(?:-report-only)?|x-content-type-options|referrer-policy|permissions-policy|x-frame-options|strict-transport-security|cross-origin-(?:opener|resource|embedder)-policy)$/;

export function readPublicBuildAssetPolicy(directory) {
  const root = realpathSync(directory);
  const manifest = JSON.parse(readFileSync(resolve(root, 'pocket-version.json'), 'utf8'));
  if (!manifest || typeof manifest.id !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.id) ||
      !Array.isArray(manifest.assets) || !manifest.assets.length || manifest.assets.length > 32 ||
      manifest.assets.some(path => typeof path !== 'string' || !hashedAsset.test(path)) ||
      new Set(manifest.assets).size !== manifest.assets.length)
    throw new Error('Invalid public build asset manifest');
  const html = readFileSync(resolve(root, 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const buildTags = (html.match(/<meta\b[^>]*>/gi) || []).filter(tag => /\bname\s*=\s*["']pocket-build["']/i.test(tag));
  if (buildTags.length !== 1 || /\bcontent\s*=\s*["']([a-f0-9]{64})["']/i.exec(buildTags[0])?.[1] !== manifest.id)
    throw new Error('Public build manifest does not match HTML build identity');
  for (const path of manifest.assets) {
    const file = resolve(root, '.' + path);
    if (!lstatSync(file).isFile() || !realpathSync(file).startsWith(root + sep))
      throw new Error('Public build asset must be a regular file inside the build');
  }
  const rules = [];
  let rule;
  for (const line of readFileSync(resolve(root, '_headers'), 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { rule = { path: line.trim(), headers: [] }; rules.push(rule); continue; }
    const header = line.trim().match(/^([A-Za-z0-9-]+):\s*(.+)$/);
    if (!rule || !header) throw new Error('Unsupported build header syntax');
    rule.headers.push([header[1].toLowerCase(), header[2]]);
  }
  const headers = {};
  for (const rule of rules) {
    const policies = rule.headers.filter(([name]) => securityHeader.test(name));
    if (!policies.length) continue;
    if (rule.path !== '/*') {
      if (!rule.path.startsWith('/') || rule.path.includes(':')) throw new Error('Unsupported asset security header rule');
      const pattern = new RegExp('^' + rule.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*') + '$');
      if (manifest.assets.some(path => pattern.test(path))) throw new Error('Asset security headers must have one global policy');
      continue;
    }
    for (const [name, value] of policies) {
      if (Object.hasOwn(headers, name)) throw new Error('Duplicate global asset security header');
      headers[name] = value;
    }
  }
  for (const name of ['content-security-policy', 'x-content-type-options', 'referrer-policy'])
    if (!headers[name]) throw new Error('Missing global asset security header');
  return { paths: manifest.assets, headers };
}

export function buildWorkerSource(profile=defaultClientConfig, assetPolicy={paths:[],headers:{}}) {
  profile=normalizeClientConfig(profile);
  const source = readFileSync(new URL('../edge/worker.mjs',import.meta.url),'utf8');
  const policyImport = 'import { htmlPreviewShellPath, htmlPreviewShellAlias, interactiveHtmlPolicy } from "../shared/html-runtime-policy.mjs";';
  if (!source.includes(policyImport)) throw new Error('Worker HTML policy contract changed');
  const assetPolicyDeclaration = 'const publicBuildAssetPolicy = { paths: [], headers: {} };';
  if (!source.includes(assetPolicyDeclaration)) throw new Error('Worker public asset policy contract changed');
  let compiled = source;
  for (const module of ['relay-policy', 'public-asset-cache']) {
    const importLine = new RegExp('^import \\{[^\\n]+\\} from "\\.\\./shared/' + module + '\\.mjs";\\n', 'm');
    if (!importLine.test(compiled)) throw new Error('Worker shared policy contract changed');
    compiled = compiled.replace(importLine, readFileSync(new URL('../shared/' + module + '.mjs', import.meta.url), 'utf8').replace(/^export /gm, '') + '\n');
  }
  return compiled.replace(policyImport, `const htmlPreviewShellPath = ${JSON.stringify(htmlPreviewShellPath)};\nconst htmlPreviewShellAlias = ${JSON.stringify(htmlPreviewShellAlias)};\nconst interactiveHtmlPolicy = ${JSON.stringify(interactiveHtmlPolicy)};`)
    .replace(assetPolicyDeclaration, `const publicBuildAssetPolicy = ${JSON.stringify(assetPolicy)};`)
    .replace('const defaultMachine = "local";',`const defaultMachine = ${JSON.stringify(profile.defaultMachine)};`)
    .replace('const publicEntryOrigin = null;',`const publicEntryOrigin = ${JSON.stringify(profile.publicOrigin)};`);
}
export function preparePages({ directory=fileURLToPath(new URL('../dist',import.meta.url)), profile=defaultClientConfig }={}) {
  const assetPolicy = readPublicBuildAssetPolicy(directory);
  const routes = ['/api/*', htmlPreviewShellPath, htmlPreviewShellAlias, ...assetPolicy.paths];
  if (routes.length > 100 || routes.some(path => path.length > 100)) throw new Error('Public asset routes exceed the Pages budget');
  writeFileSync(resolve(directory,'_worker.js'),buildWorkerSource(profile,assetPolicy));
  writeFileSync(resolve(directory,'client-config.js'),serializeClientConfig(profile));
  writeFileSync(resolve(directory,'_routes.json'),JSON.stringify({version:1,include:routes,exclude:[]}));
}
if(isMain(import.meta.url)) {
  const profile=process.env.POCKET_CLIENT_CONFIG ? JSON.parse(readFileSync(process.env.POCKET_CLIENT_CONFIG,'utf8')) : defaultClientConfig;
  preparePages({profile});
}
