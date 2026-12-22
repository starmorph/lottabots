import type { Store } from './store.ts';
import type { RoutineOccurrence } from './routines/service.ts';
/** Purge private data only after sandbox cleanup. Minimal tombstones preserve
 * artifact provenance, cross-bot handoffs and request deduplication IDs. */
export async function purgeBot(store: Store, botId: string) {
  const bot = await store.bot(botId, { includeDeleting: true });
  if (!bot.deletingAt) throw new Error('Bot deletion has not started');
  const now = Date.now();
  for (const table of [
    'chats',
    'workspace_operations',
    'project_drive_bots',
    'bot_action_rules',
    'bot_action_requests',
    'bot_event_triggers',
    'bot_event_deliveries',
    'bot_connection_requests',
    'bot_secret_requests',
    'events',
    'bot_files',
    'bot_skills',
    'bot_notes',
    'note_requests',
    'reminders',
    'reminder_requests',
    'routine_requests',
  ])
    await store.query(`DELETE FROM ${table} WHERE bot_id=$1`, [botId]);
  // Keep budget reservations: deletion must not refund already committed spend.
  for (const { json: routine } of await store.query<{
    json: import('../shared/contracts/routine.ts').Routine;
  }>('SELECT json FROM routines WHERE bot_id=$1', [botId])) {
    for (const { json: occurrence } of await store.query<{ json: RoutineOccurrence }>(
      'SELECT json FROM routine_occurrences WHERE routine_id=$1',
      [routine.id],
    )) {
      const {
        id,
        routineId,
        scheduleVersion,
        kind,
        scheduledAt,
        localTime,
        taskId,
        budgetReservation,
      } = occurrence;
      await store.query('UPDATE routine_occurrences SET json=$2 WHERE id=$1', [
        id,
        {
          id,
          routineId,
          scheduleVersion,
          kind,
          scheduledAt,
          localTime,
          taskId,
          budgetReservation,
          status: 'deleted',
          deletedAt: now,
        },
      ]);
    }
    await store.query('UPDATE routines SET json=$2 WHERE id=$1', [
      routine.id,
      { id: routine.id, botId, enabled: false, deletedAt: now },
    ]);
  }
  for (const table of ['receipts', 'result_outbox', 'recovery_payloads', 'skill_operations'])
    await store.query(
      `DELETE FROM ${table} WHERE task_id IN (SELECT id FROM tasks WHERE bot_id=$1)`,
      [botId],
    );
  // Connections can be shared by other bots; revoke only this bot's grants.
  const [{ grants, operations }] = await store.query<{
    grants: string | null;
    operations: string | null;
  }>(
    "SELECT to_regclass('bot_connection_grants') AS grants,to_regclass('connector_operations') AS operations",
  );
  if (grants) await store.query('DELETE FROM bot_connection_grants WHERE bot_id=$1', [botId]);
  if (operations)
    await store.query(
      'DELETE FROM connector_operations WHERE task_id IN (SELECT id FROM tasks WHERE bot_id=$1)',
      [botId],
    );
  for (const task of await store.tasks(botId)) {
    const { id, createdAt, parentId, rootId, depth } = task;
    await store.query('UPDATE tasks SET json=$2 WHERE id=$1', [
      id,
      {
        id,
        botId,
        createdAt,
        parentId,
        rootId,
        depth,
        status: 'cancelled',
        prompt: 'Deleted bot',
        artifactIds: [],
        deletedAt: now,
        finishedAt: now,
      },
    ]);
  }
  await store.query('DELETE FROM desktops WHERE bot_id=$1', [botId]);
  await store.saveBot({
    id: botId,
    name: 'Deleted bot',
    deletedAt: now,
    paused: true,
    ...(bot.creationRequestId ? { creationRequestId: bot.creationRequestId } : {}),
  });
}
