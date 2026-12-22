import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createSessionScope } from '../web/lib/session-scope.ts';

// QueryObserver must run its browser polling timers, without a DOM or real network.
Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });
const { QueryClient, QueryObserver } = await import('@tanstack/react-query');
const { scheduleQuery } = await import('../web/lib/schedule-query.ts');
Reflect.deleteProperty(globalThis, 'window');
const identity = {
  user: { id: 'user', label: 'Workspace' },
  workspaceId: 'workspace',
  authorizationVersion: 1,
};

for (const resource of ['routines', 'reminders'] as const) {
  test(`${resource} recover automatically after a failed background refresh`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    let unavailable = false,
      calls = 0;
    const scope = createSessionScope(
      identity,
      () => {},
      async (_path, init) => {
        assert.equal(init?.method, 'GET');
        calls++;
        if (unavailable)
          return Response.json({ error: 'Temporarily unavailable' }, { status: 503 });
        return Response.json({ [resource]: [], revision: calls });
      },
    );
    const client = new QueryClient();
    const observer = new QueryObserver(
      client,
      scheduleQuery<{ revision: number }>(scope, resource, 'bot'),
    );
    const unsubscribe = observer.subscribe(() => {});
    t.after(() => {
      unsubscribe();
      client.clear();
      scope.dispose();
    });
    await setImmediate();
    assert.equal(observer.getCurrentResult().isSuccess, true);
    unavailable = true;
    t.mock.timers.tick(resource === 'routines' ? 5000 : 3000);
    await setImmediate();
    // Exhaust bounded retries, if configured, while the server remains unavailable.
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(2000);
      await setImmediate();
    }
    assert.equal(observer.getCurrentResult().isError, true);
    assert.equal(calls, 4, 'a failed refresh gets at most three attempts');
    assert.equal(observer.getCurrentResult().data?.revision, 1, 'retain the last saved snapshot');
    unavailable = false;
    t.mock.timers.tick(30000);
    await setImmediate();
    assert.equal(
      observer.getCurrentResult().isError,
      false,
      'refresh error must clear without clicking Try again',
    );
    assert.ok((observer.getCurrentResult().data?.revision ?? 0) > 1);
  });
}

for (const failure of ['network', 'gateway'] as const) {
  test(`a brief ${failure} failure recovers before showing an error`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    let calls = 0;
    const scope = createSessionScope(
      identity,
      () => {},
      async () => {
        calls++;
        if (calls === 2) {
          if (failure === 'network') throw new TypeError('Failed to fetch');
          return new Response('<html>Bad Gateway</html>', { status: 502 });
        }
        return Response.json({ revision: calls });
      },
    );
    const client = new QueryClient();
    const observer = new QueryObserver(
      client,
      scheduleQuery<{ revision: number }>(scope, 'routines', 'bot'),
    );
    const errors: boolean[] = [];
    const unsubscribe = observer.subscribe((state) => errors.push(state.isError));
    t.after(() => {
      unsubscribe();
      client.clear();
      scope.dispose();
    });
    await setImmediate();
    t.mock.timers.tick(5000);
    await setImmediate();
    assert.equal(calls, 2);
    assert.equal(observer.getCurrentResult().data?.revision, 1);
    t.mock.timers.tick(1000);
    await setImmediate();
    assert.equal(calls, 3);
    assert.equal(observer.getCurrentResult().data?.revision, 3);
    assert.ok(errors.every((error) => !error));
  });
}

for (const status of [401, 403, 404, 400, 200]) {
  test(`HTTP ${status} with invalid JSON is not automatically retried`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    let calls = 0,
      invalidations = 0;
    const scope = createSessionScope(
      identity,
      () => invalidations++,
      async () => {
        calls++;
        return new Response('not JSON', { status });
      },
    );
    const client = new QueryClient();
    const observer = new QueryObserver(client, scheduleQuery(scope, 'reminders', 'bot'));
    const unsubscribe = observer.subscribe(() => {});
    t.after(() => {
      unsubscribe();
      client.clear();
      scope.dispose();
    });
    await setImmediate();
    assert.equal(observer.getCurrentResult().isError, true);
    t.mock.timers.tick(60000);
    await setImmediate();
    assert.equal(calls, 1);
    assert.equal(invalidations, status === 401 ? 1 : 0);
  });
}

test('disposing a session fences a pending read retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let calls = 0;
  const scope = createSessionScope(
    identity,
    () => {},
    async () => {
      calls++;
      throw new TypeError('Failed to fetch');
    },
  );
  const client = new QueryClient();
  const observer = new QueryObserver(client, scheduleQuery(scope, 'routines', 'bot'));
  const unsubscribe = observer.subscribe(() => {});
  t.after(() => {
    unsubscribe();
    client.clear();
  });
  await setImmediate();
  scope.dispose();
  t.mock.timers.tick(1000);
  await setImmediate();
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(observer.getCurrentResult().error?.name, 'AbortError');
});
