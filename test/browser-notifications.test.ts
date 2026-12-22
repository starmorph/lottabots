import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import {
  parseNotificationConfiguration,
  parseSavedInstallation,
  pushApplicationKey,
} from '../web/lib/notifications.ts';

const origin = 'https://bots.example';
const installationId = 'f0c8076f-08d5-4d27-b4b4-0cab1a19504e';
const payload = {
  version: 1,
  installationId,
  notificationId: 'reply-1',
  botId: 'bot /?secret',
  serverOrigin: origin,
  kind: 'reply',
  title: 'Private bot name',
  body: 'Private message text',
  url: 'https://attacker.example',
};

test('notification registration boundaries reject malformed storage and public config', () => {
  assert.equal(
    parseSavedInstallation({
      id: '../../other',
      scope: 'a'.repeat(64),
      preferences: { replies: true, tasks: true, reminders: true },
    }),
    null,
  );
  assert.equal(
    parseSavedInstallation({
      id: installationId,
      scope: 'account@example.com',
      preferences: { replies: true, tasks: true, reminders: true },
    }),
    null,
  );
  assert.throws(
    () => parseNotificationConfiguration({ webPushAvailable: true }),
    /Invalid notification/,
  );
  assert.throws(() => pushApplicationKey('not a key'), /Invalid push/);
  assert.throws(() => pushApplicationKey('YWJj'), /Invalid push/);
  const bytes = new Uint8Array(65);
  bytes[0] = 4;
  assert.deepEqual(pushApplicationKey(Buffer.from(bytes).toString('base64url')), bytes);
});

async function worker(current: string | null = installationId) {
  const handlers = new Map<string, (event: unknown) => void>();
  const shown: { title: string; options: { body: string; tag: string; data: unknown } }[] = [];
  const opened: string[] = [];
  // An asynchronous IndexedDB fixture exercises the actual emitted worker, not a
  // second implementation of push validation or routing.
  const indexedDB = {
    open() {
      const request: { result: unknown; onsuccess?: () => void } = {
        result: {
          close() {},
          transaction() {
            const transaction: { oncomplete?: () => void; objectStore: () => unknown } = {
              objectStore: () => ({
                get: () => operation(current),
                put: (value: string) => {
                  current = value;
                  return operation(undefined);
                },
                delete: () => {
                  current = null;
                  return operation(undefined);
                },
              }),
            };
            function operation(result: unknown) {
              const request: { result: unknown; onsuccess?: () => void } = { result };
              queueMicrotask(() => {
                request.onsuccess?.();
                transaction.oncomplete?.();
              });
              return request;
            }
            return transaction;
          },
        },
      };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  };
  const self = {
    location: { origin },
    addEventListener: (type: string, handler: (event: unknown) => void) =>
      handlers.set(type, handler),
    registration: {
      showNotification: async (
        title: string,
        options: { body: string; tag: string; data: unknown },
      ) => {
        shown.push({ title, options });
      },
    },
    clients: {
      matchAll: async () => [],
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
  };
  vm.runInNewContext(
    await readFile(new URL('../public/notifications-sw.js', import.meta.url), 'utf8'),
    { self, indexedDB, URL, setTimeout, clearTimeout },
  );
  async function dispatch(type: string, properties: Record<string, unknown>) {
    let completion: Promise<unknown> | undefined;
    const handler = handlers.get(type);
    assert.ok(handler);
    handler({
      ...properties,
      waitUntil: (value: Promise<unknown>) => {
        completion = value;
      },
    });
    assert.ok(completion);
    await completion;
  }
  return { shown, opened, dispatch };
}

test('real push worker displays only generic previews and routes to a same-origin encoded bot', async () => {
  const fixture = await worker();
  await fixture.dispatch('push', { data: { json: () => payload } });
  assert.equal(fixture.shown[0].title, "LottaBots");
  assert.equal(fixture.shown[0].options.body, 'A bot has replied.');
  assert.equal(fixture.shown[0].options.tag, 'render-bots:reply-1');
  await fixture.dispatch('notificationclick', {
    notification: { data: fixture.shown[0].options.data, close() {} },
  });
  const destination = new URL(fixture.opened[0]);
  assert.equal(destination.origin, origin);
  assert.equal(destination.pathname, '/');
  assert.equal(destination.searchParams.get('bot'), payload.botId);
});

test('delayed push for a signed-out installation remains generic and cannot route to its bot', async () => {
  const fixture = await worker(null);
  await fixture.dispatch('push', { data: { json: () => payload } });
  assert.equal(fixture.shown[0].options.body, 'Open your Bot Hub to check for updates.');
  await fixture.dispatch('notificationclick', {
    notification: { data: { installationId, botId: payload.botId }, close() {} },
  });
  assert.deepEqual(fixture.opened, [`${origin}/`]);
});

test('foreign-origin and malformed pushes receive safe visible fallback notifications', async () => {
  const fixture = await worker();
  await fixture.dispatch('push', {
    data: { json: () => ({ ...payload, serverOrigin: 'https://foreign.example' }) },
  });
  await fixture.dispatch('push', {
    data: {
      json: () => {
        throw new Error('bad JSON');
      },
    },
  });
  assert.equal(fixture.shown.length, 2);
  for (const notification of fixture.shown) {
    assert.equal(notification.options.body, 'Open your Bot Hub to check for updates.');
    assert.deepEqual(Object.keys(notification.options.data as object), []);
  }
});

test('turning off uses authenticated DELETE before removing browser registration', async () => {
  const { disableBrowserNotifications } = await import('../web/lib/notifications.ts');
  const { createSessionScope } = await import('../web/lib/session-scope.ts');
  const scope = createSessionScope(
    { user: { id: 'user', label: 'User' }, workspaceId: 'workspace', authorizationVersion: 1 },
    () => {},
    async (input, init) => {
      assert.match(String(input), /\/api\/notifications\/installations\//);
      assert.equal(init?.method, 'DELETE');
      assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/json');
      assert.ok(new Headers(init?.headers).has('X-Render-Bots-Session'));
      events.push('delete');
      return new Response('{}', { status: 200 });
    },
  );
  const digest = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope.key)),
  ).toString('hex');
  const events: string[] = [];
  let saved: string | null = JSON.stringify({
    id: installationId,
    scope: digest,
    preferences: { replies: true, tasks: true, reminders: true },
  });
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const globals = {
    localStorage: {
      getItem: () => saved,
      removeItem: () => {
        saved = null;
        events.push('clear');
      },
    },
    window: { setTimeout, clearTimeout },
    navigator: {
      serviceWorker: {
        getRegistration: async () => ({
          active: {
            scriptURL: `${origin}/notifications-sw.js`,
            postMessage: (_data: unknown, ports: MessagePort[]) => {
              ports[0].postMessage({ ok: true });
              ports[0].close();
            },
          },
          getNotifications: async () => [{ close: () => events.push('close') }],
          pushManager: {
            getSubscription: async () => ({
              unsubscribe: async () => {
                events.push('unsubscribe');
                return true;
              },
            }),
          },
        }),
      },
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  try {
    await disableBrowserNotifications(scope);
    assert.deepEqual(events, ['delete', 'clear', 'close', 'unsubscribe']);
    assert.equal(saved, null);
  } finally {
    scope.dispose();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('browser presence uses a stable page source separate from the shared installation', async () => {
  const { notificationPresence } = await import('../web/lib/notifications.ts');
  const { createSessionScope } = await import('../web/lib/session-scope.ts');
  const bodies: Record<string, unknown>[] = [];
  const scope = createSessionScope(
    { user: { id: 'user', label: 'User' }, workspaceId: 'workspace', authorizationVersion: 1 },
    () => {},
    async (input, init) => {
      assert.equal(String(input), `/api/notifications/installations/${installationId}/presence`);
      assert.equal(init?.method, 'PUT');
      assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/json');
      assert.equal(typeof init?.body, 'string');
      const body: unknown = JSON.parse(String(init?.body));
      assert.ok(body && typeof body === 'object' && !Array.isArray(body));
      assert.ok('sourceId' in body && typeof body.sourceId === 'string');
      assert.match(body.sourceId, /^[a-f0-9-]{36}$/i);
      assert.notEqual(body.sourceId, installationId);
      bodies.push({ ...body });
      return new Response('{}', { status: 200 });
    },
  );
  const digest = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope.key)),
  ).toString('hex');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () =>
        JSON.stringify({
          id: installationId,
          scope: digest,
          preferences: { replies: true, tasks: true, reminders: true },
        }),
    },
  });
  try {
    await notificationPresence(scope, 'bot-a', true);
    await notificationPresence(scope, 'bot-a', false);
    await notificationPresence(scope, 'bot-b', true);
    assert.equal(bodies.length, 3);
    assert.equal(bodies[0].sourceId, bodies[1].sourceId);
    assert.equal(bodies[1].sourceId, bodies[2].sourceId);
    assert.equal(bodies[0].botId, 'bot-a');
    assert.equal(bodies[1].botId, null);
    assert.equal(bodies[1].active, false);
    assert.equal(bodies[2].botId, 'bot-b');
  } finally {
    scope.dispose();
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
