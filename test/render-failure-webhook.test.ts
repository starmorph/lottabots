import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  renderFailureConfig,
  renderFailureRoute,
  verifyRenderFailure,
} from '../src/triggers/render-failure.ts';

const key = Buffer.alloc(32, 7);
const config = {
  signingSecret: `whsec_${key.toString('base64')}`,
  triggerToken: 'fixture.token',
  workspaceId: 'tea-fixture',
};
const event = {
  type: 'deploy_ended',
  timestamp: '2026-11-15T12:00:00Z',
  data: { id: 'evt-example', serviceId: 'srv-example', serviceName: 'Example', status: 'failed' },
};
const now = Date.parse('2026-11-16T12:00:00Z');
function signed(value: unknown = event, sentAt = now) {
  const raw = Buffer.from(JSON.stringify(value));
  const timestamp = String(Math.floor(sentAt / 1000));
  return {
    raw,
    headers: {
      'content-type': 'application/json',
      'webhook-id': 'evt-example',
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${createHmac('sha256', key).update(`evt-example.${timestamp}.`).update(raw).digest('base64')}`,
    },
  };
}

test('Render delivery signatures cover original bytes, ID and fresh timestamp', () => {
  const { raw, headers } = signed();
  const delivery = verifyRenderFailure(raw, headers, config, now);
  assert.equal(delivery?.payload.event.serviceId, 'srv-example');
  assert.equal(delivery?.payload.sentAt, event.timestamp);
  const retry = signed(event, now + 60000);
  assert.deepEqual(
    verifyRenderFailure(retry.raw, retry.headers, config, now + 60000)?.payload,
    delivery?.payload,
  );
  assert.throws(() =>
    verifyRenderFailure(Buffer.concat([raw, Buffer.from(' ')]), headers, config, now),
  );
  assert.throws(() =>
    verifyRenderFailure(raw, { ...headers, 'webhook-id': 'evt-other' }, config, now),
  );
  assert.throws(() => verifyRenderFailure(raw, headers, config, now + 300001));
  assert.throws(() => verifyRenderFailure(raw, headers, config, now - 300001));
  assert.throws(() =>
    verifyRenderFailure(
      raw,
      { ...headers, 'webhook-signature': ['bad', headers['webhook-signature']] },
      config,
      now,
    ),
  );
  assert.ok(
    verifyRenderFailure(
      raw,
      { ...headers, 'webhook-signature': `v2,invalid ${headers['webhook-signature']}` },
      config,
      now,
    ),
  );
  const mismatch = signed({ ...event, data: { ...event.data, id: 'evt-other' } });
  assert.throws(() => verifyRenderFailure(mismatch.raw, mismatch.headers, config, now));
});

test('Render receiver ignores successful/canceled/unrelated events and rejects malformed failures', () => {
  for (const value of [
    { ...event, data: { ...event.data, status: 'succeeded' } },
    { ...event, data: { ...event.data, status: 'canceled' } },
    { ...event, type: 'build_started' },
  ]) {
    const { raw, headers } = signed(value);
    assert.equal(verifyRenderFailure(raw, headers, config, now), null);
  }
  for (const value of [
    { ...event, timestamp: 'bad' },
    { ...event, data: { ...event.data, serviceId: '../secrets' } },
    { ...event, data: { ...event.data, status: 'unknown' } },
  ]) {
    const { raw, headers } = signed(value);
    assert.throws(() => verifyRenderFailure(raw, headers, config, now));
  }
  const build = signed({ ...event, type: 'build_ended' });
  assert.equal(
    verifyRenderFailure(build.raw, build.headers, config, now)?.payload.event.type,
    'build_ended',
  );
});

test('Render HTTP ingress never delivers invalid events, hides errors, and allows delivery retry', async (t) => {
  let calls = 0;
  let unavailable = true;
  const server = createServer((req, res) => {
    void renderFailureRoute(req, res, req.url || '', config, async (_delivery, token) => {
      calls++;
      assert.equal(token, config.triggerToken);
      if (unavailable) throw new Error('secret internal detail');
    });
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/workspaces/hooks/render-failures`;
  const request = signed(event, Date.now());
  const send = (headers = request.headers) =>
    fetch(url, { method: 'POST', body: request.raw, headers });
  assert.equal((await send({ ...request.headers, 'webhook-signature': 'invalid' })).status, 400);
  assert.equal(calls, 0);
  const failed = await send();
  assert.equal(failed.status, 503);
  assert.equal((await failed.text()).includes('secret'), false);
  unavailable = false;
  assert.equal((await send()).status, 200);
  assert.equal(calls, 2);
});

test('partial Render receiver configuration fails closed', () => {
  assert.equal(renderFailureConfig({}), undefined);
  assert.throws(() => renderFailureConfig({ RENDER_FAILURE_WORKSPACE_ID: 'tea-fixture' }));
  assert.deepEqual(
    renderFailureConfig({
      RENDER_FAILURE_WEBHOOK_SECRET: config.signingSecret,
      RENDER_FAILURE_TRIGGER_TOKEN: config.triggerToken,
      RENDER_FAILURE_WORKSPACE_ID: config.workspaceId,
    }),
    config,
  );
});
