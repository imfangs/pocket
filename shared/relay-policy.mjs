export const validRelayMachine = id => typeof id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(id);
export const relayMachineCookie = (id, defaultMachine) => id === defaultMachine ? 'navigator_session' : `navigator_session_${id}`;

export function relayRoute(path, method, defaultMachine) {
  const explicit = path === '/api/machines' || path.startsWith('/api/machines/');
  const match = explicit ? path.match(/^\/api\/machines\/([^/]+)(\/.*)$/) : null;
  const machineId = explicit ? match?.[1] || path.split('/')[3] || 'invalid' : defaultMachine;
  const pathname = explicit && match ? '/api' + match[2] : path;
  const feedbackHook = method === 'POST' && /^\/api\/feedback\/(?:webhook|relay\/[a-z][a-z0-9-]{0,31}|relay-status\/[a-z][a-z0-9-]{0,31})$/.test(pathname);
  const conditionalRead = method === 'GET' && (pathname === '/api/catalog' || /^\/api\/tasks\/[a-f0-9-]{36}\/(?:transcript|history)$/i.test(pathname));
  const conditionalSync = method === 'POST' && pathname === '/api/sync';
  const videoRead = ['GET', 'HEAD'].includes(method) && /^\/api\/tasks\/[a-f0-9-]{36}\/files\/[a-f0-9]{64}(?:\/audio)?$/i.test(pathname);
  const uploading = method === 'PUT' && /^\/api\/tasks\/[a-f0-9-]{36}\/attachments\/[a-f0-9-]{36}$/i.test(pathname);
  const historyPage = method === 'GET' && /^\/api\/tasks\/[a-f0-9-]{36}\/transcript-page$/i.test(pathname);
  return { explicit, machineId, pathname, valid: !explicit || !!match && validRelayMachine(machineId),
    feedbackHook, conditionalRead, conditionalSync, videoRead, uploading, historyPage };
}

export function relayRequestHeaders(route, { video = false, acceptEncoding = false } = {}) {
  return ['Content-Type', ...(route.feedbackHook ? ['webhook-id', 'webhook-timestamp', 'webhook-signature'] : ['X-Navigator-Token']),
    'Accept', ...(acceptEncoding ? ['Accept-Encoding'] : []), ...(route.conditionalRead ? ['If-None-Match'] : []),
    ...(route.conditionalSync ? ['X-Pocket-Read-Version'] : []), ...(video ? ['Range', 'If-Range'] : [])];
}

export function selectedRelayCookie(value, machineId, defaultMachine) {
  const name = relayMachineCookie(machineId, defaultMachine);
  const cookie = value?.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='));
  return cookie === undefined ? null : 'navigator_session=' + cookie.slice(name.length + 1);
}

export function relayResponseCookies(values, machineId, defaultMachine) {
  return values.filter(cookie => cookie.startsWith('navigator_session='))
    .map(cookie => relayMachineCookie(machineId, defaultMachine) + cookie.slice('navigator_session'.length));
}

export const validRelayClientVersion = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,159}$/.test(value);
export const relayTimeoutMs = route => route.uploading ? 180000 : route.historyPage ? 45000 : 20000;
export const relayFailureCode = forwarded => forwarded ? 'relay_unavailable' : 'relay_not_forwarded';
export const relayMachineMatches = (received, expected, { allowLegacyDefault = false, defaultMachine } = {}) =>
  received === expected || allowLegacyDefault && expected === defaultMachine && received === null;
export const relayStatusAllowed = (status, route) => status < 500 && (status < 300 || status >= 400 || route.conditionalRead && status === 304);
