import test from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionService } from '../src/connections/service.ts';

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture(t, pauseOn = 'read') {
  const reached = deferred(), release = deferred();
  let blocked = false, saves = 0, network = 0;
  let record = { id: 'connection-one', pluginId: 'custom-mcp', definitionId: 'custom', authProfile: 'oauth', endpoint: 'https://mcp.example.test/mcp', version: 1, status: 'not_connected', tools: [], scopes: [] };
  const repository = {
    async connection() { if (pauseOn === 'read' && !blocked) { blocked = true; reached.resolve(); await release.promise; } return structuredClone(record); },
    async saveConnection(next) { saves++; if (pauseOn === 'save' && !blocked) { blocked = true; reached.resolve(); await release.promise; } record = structuredClone(next); },
    async grants() { return []; },
  };
  const service = new ConnectionService({ repository, redirectUri: 'https://bots.example.test/api/connections/callback', fetch: async () => { network++; throw new Error('Stale callback must not call MCP'); } });
  service.oauth.close();
  service.oauth = { async complete() { return { connectionId: record.id, accessToken: 'RESURRECTION_CANARY', expiresAt: Date.now() + 60_000, issuer: 'https://identity.example.test', clientId: 'public-client', scopes: [] }; }, clearSession() {}, cancel() {}, close() {} };
  t.after(() => { release.resolve(); service.close(); });
  return { service, reached, release, get saves() { return saves; }, get network() { return network; }, input: { callbackUrl: 'https://bots.example.test/api/connections/callback?code=x&state=y', sessionId: 'operator-session', sessionExpiresAt: Date.now() + 60_000 } };
}

for (const cancel of ['logout', 'disconnect', 'close']) test(`Connector callback cannot restore credentials after ${cancel} during repository lookup`, async t => {
  const f = fixture(t), completing = f.service.complete(f.input);
  await f.reached.promise;
  if (cancel === 'logout') f.service.clearSession(f.input.sessionId);
  else if (cancel === 'disconnect') await f.service.disconnect('connection-one');
  else f.service.close();
  f.release.resolve();
  await assert.rejects(completing, { code: 'reconnect_required' });
  await assert.rejects(f.service.check('connection-one'), { code: 'reconnect_required' });
  assert.equal(f.network, 0);
});

test('Connector logout during metadata save clears the already-installed transient credential', async t => {
  const f = fixture(t, 'save'), completing = f.service.complete(f.input);
  await f.reached.promise;
  f.service.clearSession(f.input.sessionId); f.release.resolve();
  await assert.rejects(completing, { code: 'reconnect_required' });
  await assert.rejects(f.service.check('connection-one'), { code: 'reconnect_required' });
  assert.equal(f.network, 0);
});

test('Connector callback rejects missing, nonfinite and expired operator session lifetimes before exchange', async t => {
  const f = fixture(t, 'none');
  let exchanges = 0; f.service.oauth.complete = async () => { exchanges++; throw new Error('Must not exchange'); };
  for (const sessionExpiresAt of [undefined, NaN, Infinity, 'tomorrow', 0, Date.now() - 1])
    await assert.rejects(f.service.complete({ ...f.input, sessionExpiresAt }), { code: 'reconnect_required' });
  assert.equal(exchanges, 0); assert.equal(f.saves, 0);
});
