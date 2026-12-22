import type { Store } from '../store.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import type { ThreadRow } from '../multiplayer/threads.ts';

export type OnboardingThreadFacts = {
  replies?: Array<{
    at: number;
    startedAt: number;
    taskId: string;
    userId: string;
    workspaceId: string;
  }>;
  participantAdds?: Array<{ at: number; userId: string; workspaceId: string }>;
};

/** Called after a successful reply is persisted, in the same task transaction.
 * Only metadata is copied to the shared thread; personal conversations never enter this path. */
export async function recordSharedOnboardingReply(
  store: Pick<Store, 'tenantScoped' | 'workspaceId' | 'bot' | 'query'>,
  task: TaskRecord,
): Promise<void> {
  if (!store.tenantScoped || task.status !== 'completed') return;
  const bot = await store.bot(task.botId);
  if (!bot.multiplayerExecution) return;
  const [reply] = await store.query<{ present: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM chats WHERE bot_id=$1 AND json->>'taskId'=$2
      AND json->>'kind'='assistant' AND json->>'streamState'='complete'
      AND length(trim(json->>'content'))>0) AS present`,
    [task.botId, task.id],
  );
  if (!reply?.present) return;
  const [thread] = await store.query<ThreadRow>(
    'SELECT * FROM multiplayer_threads WHERE id=$1 AND execution_bot_id=$2 AND workspace_id=$3 FOR UPDATE',
    [bot.multiplayerExecution.threadId, task.botId, store.workspaceId],
  );
  if (!thread || thread.status !== 'open') return;
  const [message] = await store.query<{ author_user_id: string }>(
    'SELECT author_user_id FROM multiplayer_messages WHERE thread_id=$1 AND task_id=$2 ORDER BY created_at LIMIT 1',
    [thread.id, task.id],
  );
  if (!message) return;
  const userId = message.author_user_id;
  const participantIndex = thread.json.participants.findIndex((person) => person.id === userId);
  const workspaceId =
    userId === thread.requester_user_id
      ? thread.requester_workspace_id
      : userId === task.authorization?.userId &&
          task.authorization.workspaceId === thread.workspace_id
        ? thread.workspace_id
        : participantIndex >= 0
          ? thread.participant_workspace_ids[participantIndex]
          : undefined;
  if (!workspaceId) return;
  const previous = thread.json.onboardingFacts ?? {};
  const fact = {
    at: task.finishedAt ?? Date.now(),
    startedAt: task.createdAt,
    taskId: task.id,
    userId,
    workspaceId,
  };
  const replies = [
    ...(previous.replies ?? []).filter((item) => item.userId !== userId),
    fact,
  ].slice(-22);
  await store.query('UPDATE multiplayer_threads SET json=$2 WHERE id=$1', [
    thread.id,
    { ...thread.json, onboardingFacts: { ...previous, replies } },
  ]);
}
