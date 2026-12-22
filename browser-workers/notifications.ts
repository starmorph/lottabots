/// <reference lib="webworker" />
/** This worker handles push only. It never caches workspace pages or API responses. */
declare const self: ServiceWorkerGlobalScope;
export {};

const databaseName = 'render-bots-notifications';
const storeName = 'installation';
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200;

async function installation(value?: string | null): Promise<string | null> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(
        storeName,
        value === undefined ? 'readonly' : 'readwrite',
      );
      const store = transaction.objectStore(storeName);
      const request =
        value === undefined
          ? store.get('current')
          : value === null
            ? store.delete('current')
            : store.put(value, 'current');
      let result: unknown;
      request.onsuccess = () => {
        result = request.result;
      };
      transaction.oncomplete = () => resolve(typeof result === 'string' ? result : null);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  const data: unknown = event.data;
  if (!record(data) || data.type !== 'render-bots-notification-installation') return;
  const id = data.id;
  if (id !== null && !identifier(id)) return;
  const source = event.source;
  if (!source || !('url' in source) || new URL(source.url).origin !== self.location.origin) return;
  event.waitUntil(
    (async () => {
      await installation(id);
      if (id === null)
        for (const notification of await self.registration.getNotifications()) notification.close();
      event.ports[0]?.postMessage({ ok: true });
    })(),
  );
});
self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let data: unknown;
      try {
        data = event.data?.json();
      } catch {
        data = null;
      }
      const current = await installation().catch(() => null);
      // An old, delayed push must never expose a former account's bot or navigate into it.
      // Every received Web Push still displays a generic visible notification.
      const valid =
        record(data) &&
        data.version === 1 &&
        data.serverOrigin === self.location.origin &&
        identifier(data.installationId) &&
        data.installationId === current &&
        identifier(data.notificationId) &&
        identifier(data.botId) &&
        ['reply', 'task-completed', 'task-failed', 'reminder'].includes(String(data.kind));
      const accepted = valid && record(data) ? data : null;
      const body =
        accepted?.kind === 'reminder'
          ? 'You have a reminder.'
          : accepted?.kind === 'task-failed'
            ? 'A bot task needs your attention.'
            : accepted?.kind === 'task-completed'
              ? 'A bot task has finished.'
              : accepted?.kind === 'reply'
                ? 'A bot has replied.'
                : 'Open your Bot Hub to check for updates.';
      await self.registration.showNotification('LottaBots', {
        body,
        icon: '/assets/brand/pixel-bot-app-icon-192.png',
        tag: accepted ? `render-bots:${String(accepted.notificationId)}` : 'render-bots:update',
        data: accepted ? { installationId: current, botId: accepted.botId } : {},
      });
    })(),
  );
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const data: unknown = event.notification.data;
      const current = await installation().catch(() => null);
      const valid =
        record(data) &&
        current !== null &&
        data.installationId === current &&
        identifier(data.botId);
      const url = new URL('/', self.location.origin);
      if (valid) url.searchParams.set('bot', String(data.botId));
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = windows.find(
        (client) => new URL(client.url).origin === self.location.origin,
      );
      if (existing) {
        await existing.focus();
        const handled =
          valid &&
          (await new Promise<boolean>((resolve) => {
            const channel = new MessageChannel();
            const timer = setTimeout(() => {
              channel.port1.close();
              resolve(false);
            }, 1500);
            channel.port1.onmessage = (event: MessageEvent<unknown>) => {
              clearTimeout(timer);
              channel.port1.close();
              resolve(record(event.data) && event.data.handled === true);
            };
            existing.postMessage(
              {
                type: 'render-bots-notification-open',
                installationId: current,
                botId: String(data.botId),
              },
              [channel.port2],
            );
          }));
        if (!handled) {
          const navigated = await existing.navigate(url.href);
          await (navigated ?? existing).focus();
        }
      } else await self.clients.openWindow(url.href);
    })(),
  );
});
self.addEventListener('pushsubscriptionchange', (event) => {
  // Re-registration needs the current authenticated account. Do not bind a rotated
  // subscription from a background worker using whatever account cookie is present.
  event.waitUntil(installation(null));
});
