import type { Store } from '../store.ts';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { isRecord, isInteger } from '../../shared/contracts/validation.ts';
import type { Reminder } from '../../shared/contracts/reminder.ts';
import { randomUUID, createHash } from 'node:crypto';
import {
  REMINDER_FIELDS,
  normalizeReminder,
  publicReminder,
} from '../../shared/contracts/reminder.ts';

export const REMINDER_TOOL_NAMES = [
  'create_reminder',
  'list_reminders',
  'update_reminder',
  'cancel_reminder',
];
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        )
      : value;
const hash = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
const conflict = () =>
  Object.assign(
    new Error('Reminder changed or was already delivered. Refresh reminders before changing it.'),
    { code: 'reminder_version_conflict' },
  );

/** Only database effects: delivery and its receipt commit together. No model,
 * Workflow, sandbox or provider request is involved. Chat persistence may enqueue
 * a notification; a separate bounded worker owns external push delivery. */
export class ReminderService {
  declare store: Store;
  declare now: () => number;
  declare authorization?: Authorization;
  constructor(
    store: Store,
    { now = Date.now, authorization }: { now?: () => number; authorization?: Authorization } = {},
  ) {
    this.store = store;
    this.now = now;
    this.authorization = authorization;
  }
  async authorize() {
    if (this.store.tenantScoped) {
      if (this.authorization?.workspaceId !== this.store.workspaceId)
        throw new Error('Reminder authorization must match its workspace');
      await this.store.assertMembership(this.authorization);
    }
  }
  async list(botId: string) {
    return this.store.transaction(async () => {
      await this.authorize();
      await this.store.bot(botId);
      const rows = await this.store.query<{
        json: import('../../shared/contracts/reminder.ts').Reminder;
      }>(
        "SELECT json FROM reminders WHERE bot_id=$1 ORDER BY (status='pending') DESC,CASE WHEN status='pending' THEN due_at END ASC,due_at DESC,id LIMIT 230",
        [botId],
      );
      return { reminders: rows.map(({ json }) => publicReminder(json)) };
    });
  }
  async save(reminder: Reminder) {
    await this.store.query(
      'INSERT INTO reminders(id,bot_id,json,due_at,status) VALUES ($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET json=excluded.json,due_at=excluded.due_at,status=excluded.status',
      [reminder.id, reminder.botId, reminder, reminder.dueAt, reminder.status],
    );
    return reminder;
  }
  async operate(
    botId: string,
    operation: string,
    args: unknown,
    { requestId, sourceTaskId }: { requestId?: string; sourceTaskId?: string } = {},
  ) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 200)
      throw new Error('A stable reminder request ID is required');
    if (!['create', 'update', 'cancel'].includes(operation) || !isRecord(args))
      throw new Error('Invalid reminder operation');
    const allowed =
      operation === 'create'
        ? REMINDER_FIELDS
        : operation === 'update'
          ? ['id', 'version', ...REMINDER_FIELDS]
          : ['id', 'version'];
    if (Object.keys(args).some((key) => !allowed.includes(key)))
      throw new Error('Invalid reminder fields');
    if (
      operation !== 'create' &&
      (typeof args.id !== 'string' || !isInteger(args.version) || args.version < 1)
    )
      throw new Error('Reminder ID and current version are required');
    const fingerprint = hash({
      botId,
      operation,
      args,
      sourceTaskId,
      authorization: this.authorization,
    });
    return this.store.transaction(async () => {
      await this.authorize();
      await this.store.bot(botId);
      if (sourceTaskId) {
        const source = await this.store.task(sourceTaskId);
        if (source.botId !== botId) throw new Error('Reminder task belongs to another bot');
        const root =
          source.rootId && source.rootId !== source.id
            ? await this.store.task(source.rootId)
            : source;
        if (source.routine?.kind === 'scheduled' || root.routine?.kind === 'scheduled')
          throw new Error('Scheduled work cannot create or change reminders');
      }
      const [receipt] = await this.store.query<{
        bot_id: string;
        json: { fingerprint: string; result: { reminder: ReturnType<typeof publicReminder> } };
      }>('SELECT bot_id,json FROM reminder_requests WHERE id=$1', [requestId]);
      if (receipt) {
        if (receipt.bot_id !== botId || receipt.json.fingerprint !== fingerprint)
          throw new Error('Reminder request ID was reused with different input');
        return receipt.json.result;
      }
      let previous;
      if (operation !== 'create') {
        const [row] = await this.store.query<{
          json: import('../../shared/contracts/reminder.ts').Reminder;
        }>('SELECT json FROM reminders WHERE id=$1 AND bot_id=$2 FOR UPDATE', [args.id, botId]);
        if (!row) throw new Error('Reminder not found');
        previous = row.json;
        if (previous.version !== args.version || previous.status !== 'pending') throw conflict();
      } else {
        const [{ count }] = await this.store.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM reminders WHERE status='pending'",
        );
        if (count >= 200)
          throw new Error('This Bot Hub has reached its 200 pending reminder limit');
      }
      const now = this.now(),
        { id: _id, version: _version, ...input } = args;
      const fields =
        operation === 'cancel' ? previous! : normalizeReminder(input, previous, { now });
      const reminder = await this.save({
        ...previous,
        ...fields,
        id: previous?.id || randomUUID(),
        botId,
        version: (previous?.version || 0) + 1,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
        status: operation === 'cancel' ? 'cancelled' : 'pending',
        authorization: this.authorization,
        ...(operation === 'cancel' ? { cancelledAt: now } : {}),
      });
      const result = { reminder: publicReminder(reminder) };
      await this.store.query('INSERT INTO reminder_requests(id,bot_id,json) VALUES ($1,$2,$3)', [
        requestId,
        botId,
        { fingerprint, result },
      ]);
      return result;
    });
  }
  async tick() {
    return this.store.transaction(async () => {
      await this.authorize();
      const now = this.now();
      const rows = await this.store.query<{
        json: import('../../shared/contracts/reminder.ts').Reminder;
      }>(
        "SELECT json FROM reminders WHERE status='pending' AND due_at<=$1 ORDER BY due_at,id LIMIT 100 FOR UPDATE SKIP LOCKED",
        [new Date(now).toISOString()],
      );
      let delivered = 0;
      for (const { json: reminder } of rows) {
        // Membership changes invalidate the old authorization, even after reactivation.
        if (
          this.store.tenantScoped &&
          (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
            (key) => reminder.authorization?.[key] !== this.authorization?.[key],
          )
        ) {
          await this.save({
            ...reminder,
            status: 'cancelled',
            cancelledAt: now,
            updatedAt: now,
            version: reminder.version + 1,
          });
          continue;
        }
        const message = await this.store.chat(
          reminder.botId,
          'assistant',
          `Reminder: ${reminder.message}`,
          { id: `reminder-${reminder.id}`, time: now, reminderId: reminder.id },
        );
        await this.save({
          ...reminder,
          status: 'delivered',
          deliveredAt: now,
          updatedAt: now,
          version: reminder.version + 1,
          messageId: message.id,
        });
        delivered++;
      }
      return { delivered };
    });
  }
}
