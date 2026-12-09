import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { normalizeRelayConfig } from './config.mjs';
import { createPublicStatic } from './static.mjs';
import { relayRoute, relayRequestHeaders, selectedRelayCookie, relayResponseCookies, validRelayClientVersion,
  relayTimeoutMs, relayFailureCode, relayMachineMatches, relayStatusAllowed } from '../shared/relay-policy.mjs';

const loopback = socket => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(socket.remoteAddress);
const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const sanitizedResponseHeaders = headers => {
  const blocked = new Set([...hopHeaders, ...String(headers.connection || '').split(',').map(name => name.trim().toLowerCase())]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !blocked.has(name) && name !== 'set-cookie' && !name.startsWith('access-control-')));
};

export function makeRelay(options, { deadlineMs = relayTimeoutMs } = {}) {
  const rawDistLink = options && typeof options === 'object' ? options.distLink : undefined;
  const normalizedInput = options && typeof options === 'object' && Object.hasOwn(options, 'distLink')
    ? (({ distLink: _ignored, ...rest }) => rest)(options)
    : options;
  const config = normalizeRelayConfig(normalizedInput);
  const distLink = typeof rawDistLink === 'string' && rawDistLink.startsWith('/') && !/[\0\r\n]/.test(rawDistLink) ? rawDistLink : config.dist;
  const staticConfig = { ...config, distLink };
  let files = createPublicStatic(staticConfig);
  const origin = new URL(config.client.publicOrigin);
  const active = new Set();
  const reload = () => {
    const next = createPublicStatic(staticConfig);
    files = next;
    return { buildId: next.buildId, root: next.root };
  };
  const server = http.createServer(async (request, response) => {
    const error = (status, message, machine = 'invalid', code = 'relay_not_forwarded') => {
      if (response.destroyed || response.headersSent) return;
      response.writeHead(status, { ...files.policy.headers, 'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store', 'X-Pocket-Machine': machine }); response.end(JSON.stringify({ error: message, code }));
    };
    try {
      // Only a loopback TLS reverse proxy may supply the configured Host/proto.
      if (!loopback(request.socket) || request.headers.host?.toLowerCase() !== origin.host || request.headers['x-forwarded-proto'] !== 'https')
        return error(403, '不允许的入口');
      if (!request.url?.startsWith('/') || request.url.startsWith('//') || /[\\\0]/.test(request.url) || /%/.test(request.url.split('?')[0]) || request.url.split('?')[0].split('/').some(part => part === '.' || part === '..'))
        return error(400, '请求地址无效');
      const url = new URL(request.url, origin);
      if (url.origin !== origin.origin) return error(403, '不允许的入口');
      if (!url.pathname.startsWith('/api/')) {
        const reply = await files.response(new Request(url, { method: request.method, headers: request.headers }));
        response.writeHead(reply.status, Object.fromEntries(reply.headers));
        if (!reply.body) return response.end();
        await pipeline(Readable.fromWeb(reply.body), response).catch(() => {}); return;
      }
      const route = relayRoute(url.pathname, request.method, config.client.defaultMachine), id = route.machineId;
      if (!route.valid) return error(400, 'Mac 路径无效', id);
      if (!Object.hasOwn(config.upstreams, id)) return error(404, '未配置这台 Mac', id);
      if (route.pathname === '/api/relay/register') return error(404, '此入口不接受公开登记', id);
      const entryOrigin = request.headers.origin;
      if (entryOrigin && entryOrigin !== origin.origin || request.headers['sec-fetch-site'] === 'cross-site') return error(403, '拒绝跨站请求', id);
      if (route.feedbackHook && (entryOrigin || !['webhook-id', 'webhook-timestamp', 'webhook-signature'].every(key => request.headers[key]?.length > 0)))
        return error(401, '反馈签名缺失', id);
      if (!route.feedbackHook && !['GET', 'HEAD'].includes(request.method) && entryOrigin !== origin.origin) return error(403, '缺少同源请求信息', id);
      const video = route.videoRead && (url.searchParams.get('video') === '1' || route.pathname.endsWith('/audio'));
      const headers = {};
      const requestHopHeaders = new Set([...hopHeaders, ...String(request.headers.connection || '').split(',').map(name => name.trim().toLowerCase())]);
      for (const name of relayRequestHeaders(route, { video, acceptEncoding: true })) if (!requestHopHeaders.has(name.toLowerCase()) && request.headers[name.toLowerCase()] !== undefined) headers[name] = request.headers[name.toLowerCase()];
      const version = request.headers['x-pocket-client-version'];
      if (!route.feedbackHook && validRelayClientVersion(version)) headers['X-Pocket-Client-Version'] = version;
      const cookie = route.feedbackHook ? null : selectedRelayCookie(request.headers.cookie, id, config.client.defaultMachine);
      if (cookie !== null) headers.Cookie = cookie;
      if (entryOrigin) headers.Origin = entryOrigin;
      headers.Host = origin.host; headers['X-Forwarded-Proto'] = 'https';
      const target = new URL(route.pathname + url.search, config.upstreams[id]);
      let forwarded = false, timer;
      const client = target.protocol === 'https:' ? https : http;
      // Raw HTTP preserves gzip/br bytes and lengths. No fetch decompression,
      // response buffering, native executor, private disk cache or body logger.
      forwarded = true;
      const upstream = client.request(target, { method: request.method, headers }, incoming => {
        if (!relayMachineMatches(incoming.headers['x-pocket-machine'] ?? null, id) || !relayStatusAllowed(incoming.statusCode, route)) {
          error(503, 'Mac 暂时不可达，请稍后重试', id, 'relay_unavailable');
          if (['GET', 'HEAD'].includes(request.method)) { incoming.destroy(); upstream.destroy(); }
          else { incoming.on('end', cleanup); incoming.resume(); }
          return;
        }
        if (video) clearTimeout(timer);
        const outgoing = sanitizedResponseHeaders(incoming.headers);
        outgoing['cache-control'] = 'no-store'; outgoing['x-pocket-machine'] = id; outgoing['x-navigator-relay'] = 'self-hosted-v1';
        const cookies = relayResponseCookies(incoming.headers['set-cookie'] || [], id, config.client.defaultMachine);
        if (cookies.length) outgoing['set-cookie'] = cookies;
        if (response.destroyed) { incoming.resume(); return; }
        response.writeHead(incoming.statusCode, outgoing);
        incoming.on('error', () => { if (!response.destroyed) response.destroy(); });
        incoming.on('end', cleanup);
        if (request.method === 'HEAD') { incoming.resume(); response.end(); }
        else incoming.pipe(response);
      });
      active.add(upstream);
      const cleanup = () => { clearTimeout(timer); active.delete(upstream); };
      upstream.on('error', () => { cleanup(); error(503, '暂时无法连接 Mac，请稍后重试', id, relayFailureCode(forwarded)); });
      upstream.on('close', cleanup);
      timer = setTimeout(() => upstream.destroy(new Error('Relay deadline')), deadlineMs(route)); timer.unref();
      const read = ['GET', 'HEAD'].includes(request.method);
      response.on('close', () => { if (read && !response.writableFinished) upstream.destroy(); });
      request.on('aborted', () => { if (!request.complete) upstream.destroy(); });
      if (read) upstream.end(); else request.pipe(upstream);
    } catch { error(503, '中继暂时不可用'); }
  });
  return { server, config, reload, get buildId() { return files.buildId; }, stop() { for (const upstream of active) upstream.destroy(); server.close(); } };
}
