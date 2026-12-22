import test from 'node:test';
import assert from 'node:assert/strict';
import { ClientRequest, createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { createGateway } from '../src/hosted/gateway.ts';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  return address.port;
}

test('gateway forwarding allows connection discovery beyond the ordinary request deadline without replay', async (t) => {
  const calls: string[] = [];
  const upstream = createServer((req, res) => {
    calls.push(req.url || '');
    res.end('discovered');
  });
  const upstreamPort = await listen(upstream);
  const gateway = createGateway({
    ready: () => true,
    runtimePort: () => upstreamPort,
    frontendPort: () => upstreamPort,
  });
  const ports = [await listen(gateway)];
  t.after(async () => {
    for (const server of [gateway, upstream]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  // Deterministically simulate an upstream taking longer than 30 seconds.
  // Keep real HTTP routing and timeout error handling, without a 30-second sleep.
  const original = ClientRequest.prototype.setTimeout;
  t.mock.method(
    ClientRequest.prototype,
    'setTimeout',
    function (this: ClientRequest, milliseconds: number, callback?: () => void) {
      if (milliseconds <= 30_000) queueMicrotask(() => callback?.());
      return original.call(this, milliseconds);
    },
  );
  const id = 'c4391115-f682-44ce-bef1-5d756ae580f7';
  for (const port of ports) {
    for (const prefix of ['', '/workspaces/ws_00000000-0000-0000-0000-000000000000']) {
      for (const route of ['callback?code=fixture&state=fixture', `${id}/connect`, `${id}/check`]) {
        const path = `${prefix}/api/connections/${route}`;
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: route.startsWith('callback') ? 'GET' : 'POST',
        });
        assert.equal(response.status, 200, path);
        assert.equal(await response.text(), 'discovered');
      }
    }
    assert.equal(
      (await fetch(`http://127.0.0.1:${port}/api/state`)).status,
      503,
      'ordinary requests retain their deadline',
    );
  }
  assert.equal(
    calls.filter((path) => path.includes('/api/connections/')).length,
    6,
    'no forwarding retry',
  );
});
