import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionScope, parseSession } from '../web/lib/session-scope.ts';

const identity = {
  user: { id: 'me', label: 'Member' },
  workspaceId: 'hub',
  authorizationVersion: 1,
};

test('a session retains only validated identity fields', () => {
  assert.deepEqual(
    parseSession({ ...identity, user: { ...identity.user, extra: true }, extra: true }),
    identity,
  );
  assert.throws(() => parseSession({ ...identity, user: { id: 'me', label: 4 } }));
});

test('private requests stay on the local API and cannot forward the session through redirects', async () => {
  const calls: RequestInit[] = [];
  const scope = createSessionScope(
    identity,
    () => {},
    async (_path, init) => {
      calls.push(init ?? {});
      return Response.json({ ok: true });
    },
  );
  for (const path of [
    'https://example.test/api/state',
    '//example.test/api/state',
    '/assets',
    '/api/../files',
    '/api/%2e%2e/files',
  ]) {
    await assert.rejects(scope.blob(path), /API path/);
  }
  assert.equal(calls.length, 0);
  await scope.fetch('/api/state', { mode: 'cors', redirect: 'follow' });
  assert.equal(calls[0].mode, 'same-origin');
  assert.equal(calls[0].redirect, 'error');
});

test('a stale forbidden response cannot invalidate a replacement session while its body is read', async () => {
  let invalidations = 0;
  const started = Promise.withResolvers<void>();
  const json = Promise.withResolvers<unknown>();
  const scope = createSessionScope(
    identity,
    () => invalidations++,
    async () => {
      const response = new Response(null, { status: 403 });
      response.clone = () => {
        const copy = new Response(null, { status: 403 });
        copy.json = () => {
          started.resolve();
          return json.promise;
        };
        return copy;
      };
      return response;
    },
  );
  const result = scope.json('/api/state');
  await started.promise;
  scope.dispose();
  json.resolve({ code: 'operator_denied' });
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(invalidations, 0);
});

test('only an explicit invitation capability exposes team controls', () => {
  assert.deepEqual(parseSession({ ...identity, teamInvitations: true, owner: true }), {
    ...identity,
    teamInvitations: true,
  });
  assert.deepEqual(parseSession({ ...identity, teamInvitations: 'true' }), identity);
});
