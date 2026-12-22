import type { Authorization } from '../../shared/contracts/entities.ts';
import type { EventDelivery, EventTrigger } from '../../shared/contracts/event-trigger.ts';
import type { Routine } from '../../shared/contracts/routine.ts';
import type { RoutineService } from '../routines/service.ts';
import type { Store } from '../store.ts';
import { recoveryHash } from '../recovery/service.ts';
import { WEBHOOK_PAYLOAD_MARKER } from '../../shared/contracts/webhook-message.ts';

export type StoredEventDelivery = EventDelivery & {
  admittedAt?: number;
  queuePosition?: number;
  pending?: { payload: Record<string, unknown>; authorization?: Authorization; nonce: string };
};
type Context = { store: Store; routines: RoutineService };
export class EventQueueFullError extends Error {
  constructor() {
    super('Event queue is full; retry delivery later');
  }
}
export const EVENT_QUEUE_LIMIT = 1000;
export function publicDelivery({
  pending: _pending,
  admittedAt: _admittedAt,
  queuePosition: _queuePosition,
  ...delivery
}: StoredEventDelivery): EventDelivery {
  return delivery;
}
const promptFor = (routine: Routine, payload: Record<string, unknown>) =>
  `${routine.prompt}${WEBHOOK_PAYLOAD_MARKER}${JSON.stringify(payload)}`;
const sameScope = (left: Authorization | undefined, right: Authorization | undefined) =>
  recoveryHash(left ?? null) === recoveryHash(right ?? null);

/** Called inside the receiver's transaction. A 2xx means the event is durably retained. */
export async function acceptEvent(
  context: Context,
  trigger: EventTrigger,
  routine: Routine,
  id: string,
  digest: string,
  payload: Record<string, unknown>,
  authorization?: Authorization,
) {
  if (promptFor(routine, payload).length > 8000)
    throw new Error('Event payload and routine instructions exceed 8000 characters');
  const [{ count }] = await context.store.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM bot_event_deliveries WHERE bot_id=$1 AND json->>'status'='pending'",
    [trigger.botId],
  );
  if (count >= EVENT_QUEUE_LIMIT) throw new EventQueueFullError();
  if (!trigger.nonce) throw new Error('Webhook unavailable');
  const [{ position }] = await context.store.query<{ position: string }>(
    "SELECT (COALESCE(max((json->>'queuePosition')::bigint),0)+1)::text AS position FROM bot_event_deliveries WHERE bot_id=$1",
    [trigger.botId],
  );
  const queuePosition = Number(position);
  if (!Number.isSafeInteger(queuePosition)) throw new Error('Event queue sequence exhausted');
  const delivery: StoredEventDelivery = {
    id,
    triggerId: trigger.id,
    digest,
    queuePosition,
    receivedAt: context.routines.now(),
    status: 'pending',
    pending: { payload, nonce: trigger.nonce, ...(authorization ? { authorization } : {}) },
  };
  await context.store.query('INSERT INTO bot_event_deliveries(id,bot_id,json) VALUES ($1,$2,$3)', [
    id,
    trigger.botId,
    delivery,
  ]);
  await drainBot(context, trigger.botId);
  const [saved] = await context.store.query<{ json: StoredEventDelivery }>(
    'SELECT json FROM bot_event_deliveries WHERE id=$1',
    [id],
  );
  return publicDelivery(saved.json);
}

async function hold(context: Context, delivery: StoredEventDelivery, reason: string) {
  if (delivery.reason !== reason)
    await context.store.query('UPDATE bot_event_deliveries SET json=$2 WHERE id=$1', [
      delivery.id,
      { ...delivery, reason },
    ]);
}

/** FIFO across this bot's triggers. No Workflow dispatch or execution occurs in this transaction. */
async function drainBot(context: Context, botId: string) {
  const [row] = await context.store.query<{ json: StoredEventDelivery }>(
    "SELECT json FROM bot_event_deliveries WHERE bot_id=$1 AND json->>'status'='pending' ORDER BY (json->>'queuePosition')::bigint,id LIMIT 1",
    [botId],
  );
  if (!row) return;
  const delivery = row.json;
  if (!delivery.pending) throw new Error('Queued event payload is unavailable');
  const [source] = await context.store.query<{ json: EventTrigger }>(
    'SELECT json FROM bot_event_triggers WHERE id=$1 AND bot_id=$2',
    [delivery.triggerId, botId],
  );
  if (!source?.json.enabled) return hold(context, delivery, 'trigger_paused');
  const trigger = source.json;
  if (trigger.expiresAt <= context.routines.now())
    return hold(context, delivery, 'authorization_expired');
  if (trigger.nonce !== delivery.pending.nonce)
    return hold(context, delivery, 'authorization_changed');
  const routine = await context.routines.get(botId, trigger.routineId, { deleted: true });
  if (!routine.enabled || routine.deletedAt || routine.trigger !== 'webhook')
    return hold(context, delivery, 'routine_paused');
  const trusted = await context.routines.trusted(botId);
  if (!sameScope(delivery.pending.authorization, trusted.authorization))
    return hold(context, delivery, 'authorization_changed');
  if (trusted.bot.paused) return hold(context, delivery, 'bot_paused');
  const tasks = await context.store.tasks(botId);
  if (
    tasks.some((task) =>
      ['queued', 'dispatching', 'running', 'waiting', 'unknown', 'interrupted'].includes(
        task.status,
      ),
    )
  )
    return hold(context, delivery, 'bot_busy');
  const now = context.routines.now();
  const [{ count }] = await context.store.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM bot_event_deliveries WHERE json->>'triggerId'=$1 AND json->>'taskId' IS NOT NULL AND COALESCE((json->>'admittedAt')::bigint,(json->>'receivedAt')::bigint)>$2",
    [trigger.id, now - 3600000],
  );
  if (count >= trigger.maxPerHour) return hold(context, delivery, 'hourly_limit');
  const prompt = promptFor(routine, delivery.pending.payload);
  if (prompt.length > 8000) return hold(context, delivery, 'instructions_too_long');
  const occurrence = await context.routines.enqueue(
    { ...routine, prompt },
    {
      id: delivery.id,
      routineId: routine.id,
      scheduleVersion: routine.scheduleVersion,
      kind: 'event',
      timeZone: routine.timeZone,
      scheduledAt: new Date(delivery.receivedAt).toISOString(),
      localTime: new Date(delivery.receivedAt).toISOString(),
      createdAt: delivery.receivedAt,
    },
    trusted,
    { defer: true },
  );
  if (!occurrence.taskId) return hold(context, delivery, occurrence.reason ?? 'unavailable');
  const saved: StoredEventDelivery = {
    ...publicDelivery(delivery),
    status: 'queued',
    taskId: occurrence.taskId,
    admittedAt: now,
    queuePosition: delivery.queuePosition,
  };
  delete saved.reason;
  await context.store.query('UPDATE bot_event_deliveries SET json=$2 WHERE id=$1', [
    delivery.id,
    saved,
  ]);
}

/** Maintenance admits at most one event per bot; restart does not replay an existing task. */
export async function drainEventQueue(
  context: Context,
  atomic: (work: () => Promise<void>) => Promise<void> = (work) => context.store.transaction(work),
) {
  const bots = await context.store.transaction(() =>
    context.store.query<{ bot_id: string }>(
      "SELECT DISTINCT bot_id FROM bot_event_deliveries WHERE json->>'status'='pending' ORDER BY bot_id",
    ),
  );
  for (const { bot_id } of bots) {
    // One malformed/unavailable bot must not starve other bots. Its event remains persisted.
    try {
      await atomic(() => drainBot(context, bot_id));
    } catch {
      /* Retry admission on the next tick; no external action has been dispatched. */
    }
  }
}
