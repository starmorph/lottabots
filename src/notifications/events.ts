import type { NotificationKind } from '../../shared/contracts/notifications.ts';
import type { Store } from '../store.ts';

/** Must run in the same transaction as the durable message/task/reminder. No network here. */
export async function enqueueNotification(
  store: Pick<Store, 'query'>,
  event: { id: string; botId: string; kind: NotificationKind; hasReply?: boolean },
) {
  const now = Date.now();
  // A completed task with a reply is one alert. If replies are disabled, its task preference applies.
  await store.query(
    `
    INSERT INTO notification_outbox(id,installation_id,generation,bot_id,kind,created_at,updated_at)
    SELECT $1,id,generation,$2,
      CASE WHEN $3='task-completed' AND $5 AND (json->'preferences'->>'replies')::boolean THEN 'reply' ELSE $3 END,
      $4,$4 FROM notification_installations
    WHERE expires_at>$4 AND NOT EXISTS (SELECT 1 FROM notification_presence p WHERE p.installation_id=notification_installations.id AND p.bot_id=$2 AND p.expires_at>$4)
      AND (CASE WHEN $3='reminder' THEN (json->'preferences'->>'reminders')::boolean
        WHEN $3='reply' THEN (json->'preferences'->>'replies')::boolean
        ELSE (json->'preferences'->>'tasks')::boolean OR ($3='task-completed' AND $5 AND (json->'preferences'->>'replies')::boolean) END)
    ON CONFLICT DO NOTHING`,
    [event.id, event.botId, event.kind, now, event.hasReply ?? false],
  );
}
