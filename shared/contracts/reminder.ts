import type { Authorization } from './entities.ts';
import { isRecord, isInteger } from './validation.ts';
export type ReminderFields = { message: string; timeZone: string; dueAt: string };
export type Reminder = ReminderFields & {
  id: string;
  botId: string;
  status: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  deliveredAt?: number;
  cancelledAt?: number;
  authorization?: Authorization;
  messageId?: string;
};
export const REMINDER_FIELDS = ['message', 'dueAt', 'delaySeconds', 'timeZone'];
export function normalizeReminder(
  input: unknown,
  previous?: ReminderFields,
  { now = Date.now() } = {},
) {
  if (!isRecord(input) || Object.keys(input).some((key) => !REMINDER_FIELDS.includes(key)))
    throw new Error('Invalid reminder fields');
  const value: Record<string, unknown> = { timeZone: 'Europe/Paris', ...previous, ...input };
  if (
    typeof value.message !== 'string' ||
    !value.message.trim() ||
    value.message.length > 2000 ||
    value.message.includes('\0')
  )
    throw new Error('Reminder message must contain 1–2000 characters');
  if (typeof value.timeZone !== 'string' || value.timeZone.length > 100)
    throw new Error('Invalid reminder timezone');
  try {
    new Intl.DateTimeFormat('en', { timeZone: value.timeZone });
  } catch {
    throw new Error('Invalid reminder timezone');
  }
  if (input.dueAt !== undefined && input.delaySeconds !== undefined)
    throw new Error('Choose a due time or a delay, not both');
  let dueAt = value.dueAt;
  if (input.delaySeconds !== undefined) {
    if (!isInteger(input.delaySeconds) || input.delaySeconds < 1 || input.delaySeconds > 31536000)
      throw new Error('Reminder delay must be 1–31536000 seconds');
    dueAt = new Date(now + input.delaySeconds * 1000).toISOString();
  }
  if (
    typeof dueAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(dueAt) ||
    !Number.isFinite(Date.parse(dueAt))
  )
    throw new Error('Reminder due time must be an ISO timestamp with a timezone offset');
  if (
    new Date(`${dueAt.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== dueAt.slice(0, 10) ||
    Number(dueAt.slice(11, 13)) > 23
  )
    throw new Error('Invalid reminder calendar date or time');
  if (
    (!previous || input.dueAt !== undefined || input.delaySeconds !== undefined) &&
    Date.parse(dueAt) <= now
  )
    throw new Error('Choose a future reminder time');
  return {
    message: value.message.trim(),
    timeZone: value.timeZone,
    dueAt: new Date(dueAt).toISOString(),
  };
}
export function publicReminder(value: Reminder) {
  const {
    id,
    botId,
    message,
    dueAt,
    timeZone,
    status,
    version,
    createdAt,
    updatedAt,
    deliveredAt,
    cancelledAt,
  } = value;
  return {
    id,
    botId,
    message,
    dueAt,
    timeZone,
    status,
    version,
    createdAt,
    updatedAt,
    ...(deliveredAt !== undefined ? { deliveredAt } : {}),
    ...(cancelledAt !== undefined ? { cancelledAt } : {}),
  };
}
