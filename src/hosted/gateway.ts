import { upstreamTimeout } from './request-timeout.ts';
import type { ServerResponse } from 'http';
import { createServer, request } from 'node:http';
import { forwardClientAddress } from '../identity/client-address.ts';
const hop = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
function headers(input: import('node:http').IncomingHttpHeaders) {
  const blocked = new Set([
    ...hop,
    ...String(input.connection || '')
      .toLowerCase()
      .split(',')
      .map((x) => x.trim()),
  ]);
  return Object.fromEntries(Object.entries(input).filter(([name]) => !blocked.has(name)));
}
const unavailable = (res: ServerResponse) => {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(503, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'retry-after': '2',
  });
  res.end(JSON.stringify({ error: 'LottaBots is temporarily unavailable' }));
};
/** Stream once, including binary frames and long polls; never retry a mutation. */
export function createGateway({
  ready,
  installing = () => false,
  runtimePort,
  frontendPort,
  frontendWebSocket = false,
  clientSecret,
  trustedProxyHops = 0,
}: {
  ready: () => boolean;
  installing?: () => boolean;
  runtimePort: () => number;
  frontendPort: () => number;
  frontendWebSocket?: boolean;
  clientSecret?: string;
  trustedProxyHops?: number;
}) {
  const upgraded = new Set<import('node:stream').Duplex>();
  const server = createServer((req, res) => {
    const check = req.url?.split('?')[0];
    if (check === '/setup-health') {
      res.writeHead(ready() ? 200 : 503, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({ ok: ready(), setup: installing() }));
      return;
    }
    if (check === '/healthz') {
      if (installing()) {
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(ready() ? 200 : 503, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({ ok: ready() }));
      return;
    }
    if (!ready()) return unavailable(res);
    // Exact path prefixes only. Internal and guest routes retain backend authentication.
    const path = req.url?.split('?')[0] || '/';
    const runtime =
      path === '/login' ||
      path.startsWith('/api/') ||
      path.startsWith('/share/') ||
      path.startsWith('/hooks/') ||
      path.startsWith('/bridge/') ||
      path.startsWith('/internal/') ||
      path.startsWith('/workspaces/');
    const forwarded = headers(req.headers);
    if (clientSecret) forwardClientAddress(req, forwarded, clientSecret, trustedProxyHops);
    const upstream = request(
      {
        hostname: '127.0.0.1',
        port: runtime ? runtimePort() : frontendPort(),
        method: req.method,
        path: req.url,
        headers: forwarded,
      },
      (response) => {
        res.writeHead(response.statusCode || 502, headers(response.headers));
        response.on('error', () => res.destroy());
        response.pipe(res);
      },
    );
    upstream.setTimeout(upstreamTimeout(path), () =>
      upstream.destroy(new Error('Upstream timeout')),
    );
    upstream.on('error', () => unavailable(res));
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.on('error', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const path = req.url?.split('?')[0] || '';
    const runtime =
      /^\/(?:api\/desktops\/[a-f0-9-]+|(?:workspaces\/ws_[a-f0-9-]{36}\/)?bridge\/[a-f0-9-]+)\/vnc$/.test(
        path,
      );
    const hmr =
      frontendWebSocket &&
      path === '/__vite_hmr' &&
      req.headers['sec-websocket-protocol'] === 'vite-hmr';
    if (!ready() || (!runtime && !hmr)) {
      socket.destroy();
      return;
    }
    upgraded.add(socket);
    // Upgrade once; all authentication remains in the runtime. Never reconnect
    // an interrupted input stream or replay bytes from a previous connection.
    const upstream = request({
      hostname: '127.0.0.1',
      port: runtime ? runtimePort() : frontendPort(),
      method: 'GET',
      path: req.url,
      headers: req.headers,
    });
    const timer = setTimeout(() => {
      upstream.destroy();
      socket.destroy();
    }, 10000);
    socket.on('close', () => {
      clearTimeout(timer);
      upgraded.delete(socket);
      upstream.destroy();
    });
    upstream.on('upgrade', (response, remote, remoteHead) => {
      clearTimeout(timer);
      upgraded.add(remote);
      remote.on('error', () => socket.destroy());
      remote.on('close', () => {
        upgraded.delete(remote);
        socket.destroy();
      });
      socket.on('close', () => remote.destroy());
      socket.write(
        `HTTP/1.1 ${response.statusCode} Switching Protocols\r\n${response.rawHeaders.reduce((lines, value, index, all) => (index % 2 ? lines : lines + `${value}: ${all[index + 1]}\r\n`), '')}\r\n`,
      );
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      remote.pipe(socket);
      socket.pipe(remote);
    });
    upstream.on('response', (response) => {
      clearTimeout(timer);
      response.resume();
      socket.end(
        `HTTP/1.1 ${response.statusCode || 403} Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    });
    upstream.on('error', () => socket.destroy());
    upstream.end();
  });
  const closeConnections = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => {
    for (const socket of upgraded) socket.destroy();
    upgraded.clear();
    closeConnections();
  };
  return server;
}
