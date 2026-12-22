import {
  notificationPreferences,
  type NotificationRegistration,
} from '../../shared/contracts/notifications.ts';
import { isRecord } from '../../shared/contracts/validation.ts';

export function installationID(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
    throw new Error('Invalid installation ID');
  return value.toLowerCase();
}
export function validatePushEndpoint(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Invalid push endpoint');
  const url = new URL(value);
  // Push URLs are capabilities. Only recognized browser push services may be contacted;
  // never accept arbitrary hosts, ports, credentials, fragments or redirect destinations.
  const host = url.hostname;
  const approved =
    host === 'fcm.googleapis.com' ||
    host === 'updates.push.services.mozilla.com' ||
    /^[a-z0-9-]+\.push\.apple\.com$/.test(host) ||
    /^[a-z0-9-]+\.notify\.windows\.com$/.test(host);
  if (
    !approved ||
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error('Unsupported push endpoint');
  return url.href;
}
function base64Key(value: unknown, bytes: number): string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9_-]+={0,2}$/.test(value) ||
    Buffer.from(value, 'base64url').length !== bytes
  )
    throw new Error('Invalid push subscription key');
  return value;
}
export function notificationRegistration(input: unknown): NotificationRegistration {
  if (
    !isRecord(input) ||
    Object.keys(input).some(
      (k) => !['platform', 'preferences', 'subscription', 'token', 'environment'].includes(k),
    )
  )
    throw new Error('Invalid notification registration');
  const preferences = notificationPreferences(input.preferences);
  if (input.platform === 'web') {
    if (
      !isRecord(input.subscription) ||
      !isRecord(input.subscription.keys) ||
      input.token !== undefined ||
      input.environment !== undefined
    )
      throw new Error('Invalid web push subscription');
    const subscription = {
      endpoint: validatePushEndpoint(input.subscription.endpoint),
      keys: {
        p256dh: base64Key(input.subscription.keys.p256dh, 65),
        auth: base64Key(input.subscription.keys.auth, 16),
      },
    };
    if (Buffer.from(subscription.keys.p256dh, 'base64url')[0] !== 4)
      throw new Error('Invalid push public key');
    return { platform: 'web', preferences, subscription };
  }
  if (
    (input.platform !== 'ios' && input.platform !== 'macos') ||
    typeof input.token !== 'string' ||
    !/^(?:[a-f0-9]{2}){16,256}$/i.test(input.token) ||
    !['sandbox', 'production'].includes(String(input.environment)) ||
    input.subscription !== undefined
  )
    throw new Error('Invalid APNs registration');
  return {
    platform: input.platform,
    preferences,
    token: input.token.toLowerCase(),
    environment: input.environment === 'sandbox' ? 'sandbox' : 'production',
  };
}
