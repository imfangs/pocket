const topLevel = new Set(['index.html', 'offline.html', 'client-config.js', 'theme.js', 'language.js', 'startup.css',
  'sw.js', 'manifest.webmanifest', 'pocket-version.json', 'html-preview-runtime.js', 'html-preview-shell.html',
  'document-preview-notices.txt', 'feedback-kit-notices.txt', 'html-preview-notices.txt', 'i18next-license.txt',
  'idb-LICENSE.txt', 'pele-LICENSE.txt', 'radix-themes-LICENSE.txt', 'third-party-licenses.txt', 'third-party-notices.txt']);
const icons = new Set(['apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable.png', 'pocket-v1-16.png',
  'pocket-v1-180.png', 'pocket-v1-192.png', 'pocket-v1-32.png', 'pocket-v1-512.png', 'pocket-v1.svg']);
const pdfWasm = new Set(['jbig2.wasm', 'openjpeg.wasm', 'qcms_bg.wasm', 'jbig2_nowasm_fallback.js',
  'openjpeg_nowasm_fallback.js', 'quickjs-eval.js', 'LICENSE_JBIG2', 'LICENSE_OPENJPEG', 'LICENSE_PDFJS_JBIG2',
  'LICENSE_PDFJS_OPENJPEG', 'LICENSE_PDFJS_QCMS', 'LICENSE_QCMS']);
export function isPublicBuildPath(path, assets) {
  if (typeof path !== 'string' || /[%\\\0]/.test(path) || path.split('/').some(part => !part || part.startsWith('.'))) return false;
  if (topLevel.has(path)) return true;
  if (assets?.has('/' + path)) return true;
  if (['assets/pdfjs/cmaps/LICENSE', 'assets/pdfjs/standard_fonts/LICENSE_FOXIT', 'assets/pdfjs/standard_fonts/LICENSE_LIBERATION'].includes(path)) return true;
  if (/^assets\/pdf\.worker(?:\.min)?-[A-Za-z0-9_-]{8}\.mjs$/.test(path)) return true;
  if (/^assets\/pdfjs\/cmaps\/[A-Za-z0-9_.-]+\.bcmap$/.test(path)) return true;
  if (/^assets\/pdfjs\/standard_fonts\/[A-Za-z0-9_.-]+\.(?:pfb|ttf)$/.test(path)) return true;
  if (path.startsWith('assets/pdfjs/wasm/') && pdfWasm.has(path.slice('assets/pdfjs/wasm/'.length))) return true;
  return path.startsWith('icons/') && icons.has(path.slice('icons/'.length));
}
