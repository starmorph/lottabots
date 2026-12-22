import type { SessionScope } from './session-scope.ts';

import type {
  NotificationConfiguration,
  NotificationPreferences,
} from '../../shared/contracts/notifications.ts';
import { DEFAULT_NOTIFICATION_PREFERENCES } from '../../shared/contracts/notifications.ts';
export type {
  NotificationConfiguration,
  NotificationPreferences,
} from '../../shared/contracts/notifications.ts';
export type BrowserNotificationState = {
  supported: boolean;
  permission: NotificationPermission | 'unsupported';
  enabled: boolean;
  preferences: NotificationPreferences;
  configuration: NotificationConfiguration | null;
};
type SavedInstallation = { id: string; scope: string; preferences: NotificationPreferences };
const key = 'render-bots-notification-installation-v1';
export const notificationDefaults: NotificationPreferences = DEFAULT_NOTIFICATION_PREFERENCES;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const preferences = (value: unknown): value is NotificationPreferences =>
  record(value) &&
  typeof value.replies === 'boolean' &&
  typeof value.tasks === 'boolean' &&
  typeof value.reminders === 'boolean';
const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export function parseNotificationConfiguration(value: unknown): NotificationConfiguration {
  if (
    !record(value) ||
    typeof value.webPushAvailable !== 'boolean' ||
    typeof value.apnsAvailable !== 'boolean' ||
    !preferences(value.preferences) ||
    !(value.webPushPublicKey === null || typeof value.webPushPublicKey === 'string') ||
    !(value.unavailableReason === null || typeof value.unavailableReason === 'string')
  )
    throw new Error('Invalid notification configuration.');
  return {
    apnsAvailable: value.apnsAvailable,
    webPushAvailable: value.webPushAvailable,
    webPushPublicKey: value.webPushPublicKey,
    preferences: value.preferences,
    unavailableReason: value.unavailableReason,
  };
}
export function parseSavedInstallation(value: unknown): SavedInstallation | null {
  if (
    !record(value) ||
    !uuid(value.id) ||
    typeof value.scope !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.scope) ||
    !preferences(value.preferences)
  )
    return null;
  return { id: value.id, scope: value.scope, preferences: value.preferences };
}
export function pushApplicationKey(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid push configuration.');
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytes.length !== 65 || bytes[0] !== 4) throw new Error('Invalid push configuration.');
  return bytes;
}
export function browserPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}
const readSaved = (): SavedInstallation | null => {
  try {
    return parseSavedInstallation(JSON.parse(localStorage.getItem(key) || 'null'));
  } catch {
    return null;
  }
};
async function scopeDigest(scope: SessionScope): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope.key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
let lifecycle: Promise<unknown> = Promise.resolve();
function exclusive<T>(operation: () => Promise<T>): Promise<T> {
  const next = lifecycle.then(operation, operation);
  lifecycle = next.catch(() => undefined);
  return next;
}
async function workerInstallation(
  registration: ServiceWorkerRegistration,
  id: string | null,
): Promise<void> {
  const worker = registration.active;
  if (!worker) throw new Error('Notification worker is not ready. Try enabling again.');
  await new Promise<void>((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => {
      channel.port1.close();
      reject(new Error('Notification setup timed out. Try again.'));
    }, 5000);
    channel.port1.onmessage = () => {
      window.clearTimeout(timer);
      channel.port1.close();
      resolve();
    };
    worker.postMessage({ type: 'render-bots-notification-installation', id }, [channel.port2]);
  });
}
async function localCleanup(): Promise<void> {
  try {
    localStorage.removeItem(key);
  } catch {
    /* Browser unsubscribe remains available. */
  }
  if (!('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration('/');
  if (!registration || !registration.active?.scriptURL.endsWith('/notifications-sw.js')) return;
  await workerInstallation(registration, null).catch(() => undefined);
  for (const notification of await registration.getNotifications()) notification.close();
  const subscription = await registration.pushManager.getSubscription();
  await subscription?.unsubscribe();
}
/** Called synchronously before disposing a private session; queued cleanup is ordered
 * before setup for the next identity. Server logout separately revokes its registrations. */
export function clearBrowserNotifications(): Promise<void> {
  if (typeof navigator === 'undefined') return Promise.resolve();
  return exclusive(localCleanup).catch(() => undefined);
}
async function request(
  scope: SessionScope,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<Response> {
  return scope.fetch(path, {
    method,
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const installationPath = (id: string) =>
  `/api/notifications/installations/${encodeURIComponent(id)}`;
async function requireSuccess(response: Response): Promise<void> {
  if (response.ok) return;
  throw new Error(
    response.status === 404
      ? 'Notifications are not available on this Bot Hub yet.'
      : 'Could not save notification settings. Try again.',
  );
}
export async function readBrowserNotifications(
  scope: SessionScope,
): Promise<BrowserNotificationState> {
  return exclusive(async () => {
    const supported = browserPushSupported();
    const digest = await scopeDigest(scope);
    let saved = readSaved();
    if (saved && saved.scope !== digest) {
      await localCleanup();
      saved = null;
    }
    scope.assertActive();
    const response = await request(scope, '/api/notifications/config');
    await requireSuccess(response);
    const configuration = parseNotificationConfiguration(await response.json());
    scope.assertActive();
    let enabled = false;
    if (supported && saved) {
      const registration = await navigator.serviceWorker.getRegistration('/');
      const subscription = await registration?.pushManager.getSubscription();
      const metadata = await request(scope, installationPath(saved.id));
      if (metadata.status === 404 || !subscription || Notification.permission !== 'granted') {
        await localCleanup();
        saved = null;
      } else {
        await requireSuccess(metadata);
        const value: unknown = await metadata.json();
        if (
          !record(value) ||
          value.id !== saved.id ||
          value.platform !== 'web' ||
          value.enabled !== true ||
          !preferences(value.preferences)
        )
          throw new Error('Invalid notification registration.');
        saved = { ...saved, preferences: value.preferences };
        enabled = true;
        if (registration) await workerInstallation(registration, saved.id);
      }
    }
    scope.assertActive();
    return {
      supported,
      permission: supported ? Notification.permission : 'unsupported',
      enabled,
      preferences: saved?.preferences ?? configuration.preferences,
      configuration,
    };
  });
}
/** Permission must be requested directly from the user's click, before any network work. */
export async function enableBrowserNotifications(
  scope: SessionScope,
  configuration: NotificationConfiguration,
  selected: NotificationPreferences,
): Promise<void> {
  if (!browserPushSupported())
    throw new Error('Push notifications are not supported in this browser.');
  if (!configuration.webPushAvailable || !configuration.webPushPublicKey)
    throw new Error('Web push has not been configured for this Bot Hub.');
  const applicationKey = pushApplicationKey(configuration.webPushPublicKey);
  const permission = await Notification.requestPermission();
  if (permission !== 'granted')
    throw new Error(
      permission === 'denied'
        ? 'Notifications are blocked. Allow them in your browser’s site settings, then try again.'
        : 'Notifications were not enabled. You can try again whenever you’re ready.',
    );
  await exclusive(async () => {
    scope.assertActive();
    const digest = await scopeDigest(scope);
    const previous = readSaved();
    if (previous && previous.scope !== digest) await localCleanup();
    const id = previous?.scope === digest ? previous.id : crypto.randomUUID();
    try {
      localStorage.setItem(key, JSON.stringify({ id, scope: digest, preferences: selected }));
    } catch {
      throw new Error('Browser storage is unavailable. Notifications could not be enabled safely.');
    }
    const registration = await navigator.serviceWorker.register('/notifications-sw.js', {
      scope: '/',
      updateViaCache: 'none',
    });
    await navigator.serviceWorker.ready;
    scope.assertActive();
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && subscription.options.applicationServerKey) {
      const previousKey = new Uint8Array(subscription.options.applicationServerKey);
      if (
        previousKey.length !== applicationKey.length ||
        previousKey.some((byte, index) => byte !== applicationKey[index])
      ) {
        await subscription.unsubscribe();
        subscription = null;
      }
    }
    if (!subscription)
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationKey,
      });
    scope.assertActive();
    const serialized = subscription.toJSON();
    if (!serialized.endpoint || !serialized.keys?.p256dh || !serialized.keys.auth)
      throw new Error('The browser returned an invalid push subscription.');
    const response = await request(scope, installationPath(id), 'PUT', {
      platform: 'web',
      preferences: selected,
      subscription: {
        endpoint: serialized.endpoint,
        keys: { p256dh: serialized.keys.p256dh, auth: serialized.keys.auth },
      },
    });
    await requireSuccess(response);
    scope.assertActive();
    try {
      localStorage.setItem(key, JSON.stringify({ id, scope: digest, preferences: selected }));
    } catch {
      await request(scope, installationPath(id), 'DELETE').catch(() => undefined);
      await subscription.unsubscribe();
      throw new Error('Browser storage is unavailable. Notifications could not be enabled safely.');
    }
    await workerInstallation(registration, id);
  });
}
export async function disableBrowserNotifications(scope: SessionScope): Promise<void> {
  await exclusive(async () => {
    const saved = readSaved();
    if (saved && saved.scope === (await scopeDigest(scope))) {
      const response = await request(scope, installationPath(saved.id), 'DELETE');
      if (response.status !== 404) await requireSuccess(response);
    }
    await localCleanup();
  });
}
// One source per page runtime. Never share it through local/session storage: tabs
// share a push subscription but must own independent foreground leases.
let pagePresenceSource: string | undefined;

export async function notificationPresence(
  scope: SessionScope,
  botId: string | null,
  active: boolean,
): Promise<void> {
  const saved = readSaved();
  if (!saved || saved.scope !== (await scopeDigest(scope))) return;
  scope.assertActive();
  const response = await request(scope, `${installationPath(saved.id)}/presence`, 'PUT', {
    active,
    botId: active ? botId : null,
    sourceId: (pagePresenceSource ??= crypto.randomUUID()),
  });
  if (response.status !== 404) await requireSuccess(response);
}

export async function notificationRoute(
  scope: SessionScope,
  value: unknown,
): Promise<string | null> {
  if (
    !record(value) ||
    value.type !== 'render-bots-notification-open' ||
    typeof value.botId !== 'string' ||
    !value.botId ||
    value.botId.length > 200
  )
    return null;
  const saved = readSaved();
  if (!saved || saved.id !== value.installationId || saved.scope !== (await scopeDigest(scope)))
    return null;
  scope.assertActive();
  return value.botId;
}

export async function restoreBrowserNotifications(scope: SessionScope): Promise<void> {
  if (readSaved()) await readBrowserNotifications(scope);
  else await clearBrowserNotifications();
}
