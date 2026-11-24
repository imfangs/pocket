import { createReadStream, lstatSync, realpathSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { readPublicBuildAssetPolicy } from '../bin/prepare-pages.mjs';
import { serializeClientConfig } from '../shared/client-config.mjs';
import { publicAssetRequest, publicAssetResponseHeaders } from '../shared/public-asset-cache.mjs';
import { htmlPreviewShellPath, htmlPreviewShellAlias, interactiveHtmlPolicy } from '../shared/html-runtime-policy.mjs';

const topLevel = new Set(['index.html', 'offline.html', 'client-config.js', 'theme.js', 'language.js', 'startup.css',
  'sw.js', 'manifest.webmanifest', 'pocket-version.json', 'html-preview-runtime.js', 'html-preview-shell.html']);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream' };

export function createPublicStatic(config) {
  const root = realpathSync(config.dist), policy = readPublicBuildAssetPolicy(root), paths = new Set(policy.paths);
  const publicClient = Buffer.from(serializeClientConfig(config.client));
  async function fetchAsset(request) {
    const url = new URL(request.url), path = url.pathname;
    const headers = new Headers(policy.headers); headers.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers });
    let bytes, stream, size, extension;
    if (path === '/client-config.js') { bytes = publicClient; size = bytes.length; extension = '.js'; }
    else {
      const relative = path === '/' ? 'index.html' : path === htmlPreviewShellAlias ? htmlPreviewShellPath.slice(1) : path.slice(1);
      const parts = relative.split('/');
      if (/%|\\|\0/.test(relative) || parts.some(part => !part || part.startsWith('.')) ||
          relative.startsWith('_') || !types[extname(relative)] ||
          !(topLevel.has(relative) || /^[a-z0-9.-]+(?:-LICENSE|-notices|-licenses)\.txt$/i.test(relative) ||
            ['assets', 'icons'].includes(parts[0]) && !['.json', '.html'].includes(extname(relative))))
        return new Response(null, { status: 404, headers });
      const file = resolve(root, relative);
      try {
        let component = root;
        for (const part of parts) { component = resolve(component, part); if (lstatSync(component).isSymbolicLink()) return new Response(null, { status: 404, headers }); }
        if (!lstatSync(file).isFile() || !realpathSync(file).startsWith(root + sep)) return new Response(null, { status: 404, headers });
        size = lstatSync(file).size; extension = extname(file);
        stream = () => Readable.toWeb(createReadStream(file));
      } catch { return new Response(null, { status: 404, headers }); }
    }
    headers.set('Content-Type', types[extension]); headers.set('Content-Length', String(size));
    if ([htmlPreviewShellPath, htmlPreviewShellAlias].includes(path)) {
      if (url.search) return new Response(null, { status: 400, headers });
      headers.set('Content-Security-Policy', interactiveHtmlPolicy); headers.delete('X-Frame-Options');
    }
    if (path === '/sw.js') headers.set('Service-Worker-Allowed', '/');
    return new Response(request.method === 'HEAD' ? null : bytes || stream(), { status: 200, headers });
  }
  return { policy, async response(request) {
    const url = new URL(request.url), listed = paths.has(url.pathname);
    const internal = listed ? publicAssetRequest(request, paths) : { request, eligible: false };
    const response = await fetchAsset(internal.request);
    if (!listed) return response;
    // The local public file adapter is operator-owned; no-store is its default
    // for every non-hashed file. Hash eligibility supplies the public policy.
    const headers = new Headers(response.headers); headers.delete('Cache-Control');
    const publicResponse = new Response(response.body, { status: response.status, headers });
    return new Response(publicResponse.body, { status: publicResponse.status,
      headers: publicAssetResponseHeaders(request, publicResponse, internal.eligible, policy.headers) });
  } };
}
