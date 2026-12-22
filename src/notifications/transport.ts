import { createPrivateKey } from 'node:crypto';
import { connect } from 'node:http2';
import { importPKCS8, SignJWT } from 'jose';
import * as webPush from 'web-push';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationConfiguration,
  type NotificationPayload,
  type NotificationRegistration,
} from '../../shared/contracts/notifications.ts';
import { validatePushEndpoint } from './registration.ts';

export type PushOutcome = 'sent' | 'invalid' | 'rejected' | 'unknown' | 'suppressed';
export type NotificationTransport = {
  configuration(): NotificationConfiguration;
  send(
    registration: NotificationRegistration,
    payload: NotificationPayload,
    active: () => boolean,
  ): Promise<PushOutcome>;
};
export function createNotificationTransport(
  env: NodeJS.ProcessEnv = process.env,
): NotificationTransport {
  const vapidPublic = env.NOTIFICATIONS_VAPID_PUBLIC_KEY;
  const vapidPrivate = env.NOTIFICATIONS_VAPID_PRIVATE_KEY;
  const vapidSubject = env.NOTIFICATIONS_VAPID_SUBJECT;
  const apnsKey = env.NOTIFICATIONS_APNS_PRIVATE_KEY?.replace(/\\n/g, '\n');
  const keyID = env.NOTIFICATIONS_APNS_KEY_ID;
  const teamID = env.NOTIFICATIONS_APNS_TEAM_ID;
  const topics = {
    ios: env.NOTIFICATIONS_APNS_IOS_TOPIC,
    macos: env.NOTIFICATIONS_APNS_MACOS_TOPIC,
  };
  let webAvailable = false;
  let apnsAvailable = false;
  try {
    if (vapidPublic && vapidPrivate && vapidSubject) {
      webPush.getVapidHeaders(
        'https://fcm.googleapis.com',
        vapidSubject,
        vapidPublic,
        vapidPrivate,
        'aes128gcm',
      );
      webAvailable = true;
    }
  } catch {
    /* Malformed credentials disable this transport without exposing their values. */
  }
  try {
    if (
      apnsKey &&
      /^[A-Z0-9]{10}$/.test(keyID || '') &&
      /^[A-Z0-9]{10}$/.test(teamID || '') &&
      topics.ios &&
      topics.macos &&
      Object.values(topics).every(
        (topic) => typeof topic === 'string' && /^[A-Za-z0-9.-]{3,200}$/.test(topic),
      )
    ) {
      const key = createPrivateKey(apnsKey);
      apnsAvailable =
        key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
    }
  } catch {
    /* Keep private signing material out of response bodies and logs. */
  }
  let signedToken: { value: string; time: number } | undefined;
  const configuration = (): NotificationConfiguration => ({
    webPushPublicKey: webAvailable ? vapidPublic! : null,
    webPushAvailable: webAvailable,
    apnsAvailable,
    preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    unavailableReason:
      !webAvailable && !apnsAvailable
        ? 'Push delivery is not configured for this Bot Hub yet.'
        : null,
  });
  async function jwt() {
    if (signedToken && Date.now() - signedToken.time < 45 * 60_000) return signedToken.value;
    const key = await importPKCS8(apnsKey!, 'ES256');
    const value = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: keyID! })
      .setIssuer(teamID!)
      .setIssuedAt()
      .sign(key);
    signedToken = { value, time: Date.now() };
    return value;
  }
  return {
    configuration,
    async send(registration, payload, active) {
      if (!active()) return 'suppressed';
      if (registration.platform === 'web') {
        if (!webAvailable || !registration.subscription) return 'rejected';
        try {
          validatePushEndpoint(registration.subscription.endpoint);
          await webPush.sendNotification(registration.subscription, JSON.stringify(payload), {
            TTL: 3600,
            urgency: 'normal',
            timeout: 10_000,
            vapidDetails: {
              subject: vapidSubject!,
              publicKey: vapidPublic!,
              privateKey: vapidPrivate!,
            },
          });
          return 'sent';
        } catch (error) {
          const status =
            error && typeof error === 'object' && 'statusCode' in error
              ? error.statusCode
              : undefined;
          return status === 404 || status === 410
            ? 'invalid'
            : typeof status === 'number'
              ? 'rejected'
              : 'unknown';
        }
      }
      if (!apnsAvailable || !registration.token || !registration.environment) return 'rejected';
      const topic = topics[registration.platform];
      let authorization: string;
      try {
        authorization = await jwt();
      } catch {
        return 'rejected';
      }
      // APNs token signing yields to logout and shutdown.
      if (!active()) return 'suppressed';
      return new Promise<PushOutcome>((resolve) => {
        const client = connect(
          registration.environment === 'sandbox'
            ? 'https://api.sandbox.push.apple.com'
            : 'https://api.push.apple.com',
        );
        let settled = false;
        const finish = (result: PushOutcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          client.destroy();
          resolve(result);
        };
        const timer = setTimeout(() => finish('unknown'), 10_000);
        client.on('error', () => finish('unknown'));
        const request = client.request({
          ':method': 'POST',
          ':path': `/3/device/${registration.token}`,
          authorization: `bearer ${authorization}`,
          'apns-topic': topic,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600),
          'apns-collapse-id': payload.notificationId.slice(0, 64),
        });
        let status = 0;
        let body = '';
        request.on('response', (headers) => {
          status = Number(headers[':status']);
        });
        request.on('data', (chunk: Buffer) => {
          if (body.length < 4096) body += chunk.toString('utf8');
        });
        request.on('error', () => finish('unknown'));
        request.on('end', () =>
          finish(
            status === 200
              ? 'sent'
              : status === 410 ||
                  (status === 400 && /BadDeviceToken|DeviceTokenNotForTopic/.test(body))
                ? 'invalid'
                : 'rejected',
          ),
        );
        request.end(
          JSON.stringify({
            ...payload,
            aps: {
              alert: { title: payload.title, body: payload.body },
              sound: 'default',
              'thread-id': payload.botId,
            },
          }),
        );
      });
    },
  };
}
