import { isRecord } from './validation.ts';

export type NotificationPlatform = 'web' | 'ios' | 'macos';
export type NotificationKind = 'reply' | 'task-completed' | 'task-failed' | 'reminder';
export type NotificationPreferences = { replies: boolean; tasks: boolean; reminders: boolean };
export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  replies: true,
  tasks: true,
  reminders: true,
};
export type NotificationConfiguration = {
  webPushPublicKey: string | null;
  webPushAvailable: boolean;
  apnsAvailable: boolean;
  preferences: NotificationPreferences;
  unavailableReason: string | null;
};
export type NotificationInstallation = {
  id: string;
  platform: NotificationPlatform;
  preferences: NotificationPreferences;
  enabled: true;
};
export type WebPushSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
export type NotificationRegistration = {
  platform: NotificationPlatform;
  preferences: NotificationPreferences;
  subscription?: WebPushSubscription;
  token?: string;
  environment?: 'sandbox' | 'production';
};
export type NotificationPayload = {
  version: 1;
  notificationId: string;
  installationId: string;
  botId: string;
  userId: string;
  workspaceId: string;
  serverOrigin: string;
  kind: NotificationKind;
  title: string;
  body: string;
  url: string;
};
export function notificationPreferences(input: unknown): NotificationPreferences {
  if (
    !isRecord(input) ||
    typeof input.replies !== 'boolean' ||
    typeof input.tasks !== 'boolean' ||
    typeof input.reminders !== 'boolean' ||
    Object.keys(input).some((k) => !['replies', 'tasks', 'reminders'].includes(k))
  )
    throw new Error('Invalid notification preferences');
  return { replies: input.replies, tasks: input.tasks, reminders: input.reminders };
}
