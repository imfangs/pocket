export function publicAssetRequest(request, paths) {
  const url = new URL(request.url), eligible = paths.has(url.pathname) && !url.search &&
    ['GET', 'HEAD'].includes(request.method) && !request.headers.has('Range') && !request.headers.has('If-Range');
  const headers = new Headers(request.headers);
  if (eligible) { headers.delete('If-None-Match'); headers.delete('If-Modified-Since'); }
  return { eligible, request: new Request(request, { headers, redirect: 'manual' }) };
}

export function publicAssetResponseHeaders(request, response, eligible, securityHeaders) {
  const path = new URL(request.url).pathname, headers = new Headers(response.headers);
  const mime = headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  const correctType = path.endsWith('.css') ? mime === 'text/css'
    : ['text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript'].includes(mime);
  const sensitiveCache = /(?:^|,)\s*(?:private|no-store)(?:\s*(?:=|,|$))/i.test(headers.get('Cache-Control') || '');
  const sensitiveVary = (headers.get('Vary') || '').split(',').some(name => ['*', 'cookie', 'authorization'].includes(name.trim().toLowerCase()));
  const immutable = eligible && response.status === 200 && correctType && !response.redirected &&
    !headers.has('Location') && !headers.has('Content-Range') && !headers.has('Set-Cookie') && !sensitiveCache && !sensitiveVary;
  for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
  headers.set('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-store');
  return headers;
}
