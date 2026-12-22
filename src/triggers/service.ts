import { randomBytes, randomUUID } from 'node:crypto';
import type { Store } from '../store.ts';
import type { RoutineService } from '../routines/service.ts';
import type { EventTrigger } from '../../shared/contracts/event-trigger.ts';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import { recoveryHash } from '../recovery/service.ts';
import { fields, identifier, revision } from '../catalog/validation.ts';
import { workspaceOperation } from '../catalog/repository.ts';
import { acceptEvent, publicDelivery, type StoredEventDelivery } from './queue.ts';
import { signTriggerCapability, verifyTriggerCapability } from './capability.ts';

type Context = { store: Store; routines: RoutineService };
const publicTrigger = ({ nonce, ...trigger }: EventTrigger) => ({
  ...trigger,
  hasSecret: Boolean(nonce),
});

export async function listTriggers(store: Store, botId: string) {
  await store.bot(botId);
  const rows = await store.query<{ json: EventTrigger }>(
    'SELECT json FROM bot_event_triggers WHERE bot_id=$1 ORDER BY id',
    [botId],
  );
  return Promise.all(
    rows.map(async ({ json }) => {
      const pending = await store.query<{ reason: string | null }>(
        "SELECT json->>'reason' AS reason FROM bot_event_deliveries WHERE bot_id=$1 AND json->>'triggerId'=$2 AND json->>'status'='pending' ORDER BY (json->>'queuePosition')::bigint,id",
        [botId, json.id],
      );
      return {
        ...publicTrigger(json),
        pendingCount: pending.length,
        ...(pending[0]?.reason ? { queueReason: pending[0].reason } : {}),
      };
    }),
  );
}
export async function createTrigger(context: Context, value: unknown, requestId: string) {
  const input = fields(value, ['botId', 'routineId', 'eventType', 'maxPerHour']);
  const botId = identifier(input.botId);
  const eventType = identifier(input.eventType, 'Event type');
  const maxPerHour = input.maxPerHour ?? 10;
  if (
    typeof maxPerHour !== 'number' ||
    !Number.isSafeInteger(maxPerHour) ||
    maxPerHour < 1 ||
    maxPerHour > 60
  )
    throw new Error('Choose 1–60 deliveries per hour');
  return workspaceOperation(context.store, requestId, input, botId, async () => {
    await context.routines.access(botId);
    const routine = await context.routines.get(botId, identifier(input.routineId));
    if (routine.trigger !== 'webhook') throw new Error('Choose an event-only routine');
    if ((await listTriggers(context.store, botId)).length >= 20)
      throw new Error('This bot has reached its webhook limit');
    const now = Date.now();
    const trigger: EventTrigger = {
      id: randomUUID(),
      botId,
      routineId: routine.id,
      eventType,
      maxPerHour,
      enabled: false,
      version: 1,
      createdAt: now,
      expiresAt: now + 90 * 86400000,
    };
    await context.store.query('INSERT INTO bot_event_triggers(id,bot_id,json) VALUES ($1,$2,$3)', [
      trigger.id,
      botId,
      trigger,
    ]);
    return {
      ...publicTrigger(trigger),
      message:
        'Event trigger created. Enable it in Bot settings → Automations when ready to connect the source.',
    };
  });
}
export async function configureTrigger(
  context: Context,
  botId: string,
  id: string,
  value: unknown,
  secret: string,
  scope?: Authorization,
) {
  const input = fields(value, ['version', 'enabled', 'rotate', 'manageRoutine']);
  if (typeof input.enabled !== 'boolean' || typeof input.rotate !== 'boolean')
    throw new Error('Invalid webhook settings');
  if (input.manageRoutine !== undefined && typeof input.manageRoutine !== 'boolean')
    throw new Error('Invalid routine setting');
  const enabled = input.enabled,
    rotate = input.rotate;
  return context.store.transaction(async () => {
    await context.routines.access(botId);
    const [row] = await context.store.query<{ json: EventTrigger }>(
      'SELECT json FROM bot_event_triggers WHERE id=$1 AND bot_id=$2',
      [identifier(id), botId],
    );
    if (!row || row.json.version !== revision(input.version))
      throw new Error('Webhook changed. Reload before editing.');
    const trigger: EventTrigger = {
      ...row.json,
      version: row.json.version + 1,
      enabled,
      ...(rotate
        ? { nonce: randomBytes(32).toString('hex'), expiresAt: Date.now() + 90 * 86400000 }
        : {}),
    };
    if (enabled && (!trigger.nonce || trigger.expiresAt <= Date.now()))
      throw new Error('Generate a new webhook secret before enabling');
    if (input.manageRoutine) {
      const routine = await context.routines.get(botId, trigger.routineId);
      if (routine.trigger !== 'webhook') throw new Error('Choose an event-only routine');
      const otherEnabled =
        !enabled &&
        (await listTriggers(context.store, botId)).some(
          (other) => other.id !== trigger.id && other.routineId === routine.id && other.enabled,
        );
      if (!otherEnabled)
        await context.routines.operate(
          botId,
          enabled ? 'update' : 'pause',
          { id: routine.id, ...(enabled ? { enabled: true } : {}) },
          {
            requestId: `trigger:${trigger.id}:${trigger.version}`,
          },
        );
    }
    await context.store.query('UPDATE bot_event_triggers SET json=$2 WHERE id=$1', [id, trigger]);
    return {
      trigger: publicTrigger(trigger),
      ...(rotate && trigger.nonce
        ? {
            token: signTriggerCapability(
              {
                version: 1,
                triggerId: id,
                nonce: trigger.nonce,
                expiresAt: trigger.expiresAt,
                ...(scope ? { scope } : {}),
              },
              secret,
            ),
          }
        : {}),
    };
  });
}

export async function receiveEvent(
  context: Context,
  id: string,
  token: string,
  secret: string,
  deliveryId: unknown,
  value: unknown,
  scope?: Authorization,
  authenticatedAt?: number,
) {
  const capability = verifyTriggerCapability(token, secret);
  if (
    capability.triggerId !== id ||
    recoveryHash(capability.scope ?? null) !== recoveryHash(scope ?? null)
  )
    throw new Error('Webhook scope mismatch');
  const externalId = identifier(deliveryId, 'Delivery ID');
  if (
    !isRecord(value) ||
    JSON.stringify(value).length > 16000 ||
    typeof value.sentAt !== 'string' ||
    !Number.isFinite(Date.parse(value.sentAt)) ||
    !Number.isFinite(authenticatedAt ?? Date.parse(value.sentAt)) ||
    Math.abs(Date.now() - (authenticatedAt ?? Date.parse(value.sentAt))) > 5 * 60000
  )
    throw new Error('Send a JSON object up to 16 KB with a sentAt timestamp within five minutes');
  return context.store.transaction(async () => {
    const [row] = await context.store.query<{ json: EventTrigger }>(
      'SELECT json FROM bot_event_triggers WHERE id=$1',
      [id],
    );
    if (
      !row ||
      !row.json.enabled ||
      row.json.nonce !== capability.nonce ||
      row.json.expiresAt !== capability.expiresAt
    )
      throw new Error('Webhook unavailable');
    const trigger = row.json;
    await context.routines.access(trigger.botId);
    const routine = await context.routines.get(trigger.botId, trigger.routineId);
    if (!routine.enabled || routine.trigger !== 'webhook')
      throw new Error('Event routine is paused or changed');
    if (value.type !== trigger.eventType) throw new Error('Event type does not match this webhook');
    const key = recoveryHash([id, externalId]);
    const digest = recoveryHash(value);
    const [previous] = await context.store.query<{ json: StoredEventDelivery }>(
      'SELECT json FROM bot_event_deliveries WHERE id=$1',
      [key],
    );
    if (previous) {
      if (previous.json.digest !== digest)
        throw new Error('Delivery ID was reused with different content');
      return publicDelivery(previous.json);
    }
    return acceptEvent(context, trigger, routine, key, digest, value, scope);
  });
}
