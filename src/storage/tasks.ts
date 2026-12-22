import { recordSharedOnboardingReply } from '../onboarding/shared-events.ts';
import { enqueueNotification } from '../notifications/events.ts';
import { qualifiedSelection } from '../providers/catalog.ts';
import { taskModel } from '../providers/configuration.ts';
import { normalizeModelSelection } from '../../shared/contracts/model-settings.ts';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Authorization, TaskRecord } from '../../shared/contracts/entities.ts';
import { quoteMessage } from '../../shared/contracts/message.ts';
import { joinedReplyText } from '../../shared/contracts/reply-parts.ts';
import { persistReplyParts } from './reply-parts.ts';
import { snapshotToolPolicy } from '../../shared/contracts/tool-capability.ts';
import type { Store } from '../store.ts';
import { text } from '../store.ts';
type Context = Pick<
  Store,
  | 'modelCatalog'
  | 'defaultModel'
  | 'modelSettings'
  | 'query'
  | 'transaction'
  | 'task'
  | 'bot'
  | 'validateArtifactIds'
  | 'tenantScoped'
  | 'workspaceId'
  | 'assertMembership'
  | 'requestedTask'
  | 'chatMessage'
  | 'tasks'
  | 'saveTask'
  | 'chat'
  | 'artifacts'
  | 'bots'
>;
/** Preserve legacy recovery identity; never modify deleted task tombstones. */
export async function migrateTaskModels(this: Context): Promise<void> {
  await this.transaction(async () => {
    for (const task of await this.tasks()) {
      if (task.deletedAt || task.modelConfiguration) continue;
      const modelConfiguration = task.recovery?.modelConfiguration
        ? taskModel(task)
        : { ...this.defaultModel, protocolVersion: 1 as const };
      await this.saveTask({ ...task, modelConfiguration, legacyModelConfiguration: true });
    }
  });
}
export async function tasks(this: Context, botId?: string): Promise<TaskRecord[]> {
  return (
    await this.query<{ json: import('../../shared/contracts/entities.ts').TaskRecord }>(
      `SELECT json FROM tasks ${botId ? 'WHERE bot_id=$1' : ''} ORDER BY created_at,seq`,
      botId ? [botId] : [],
    )
  ).map((r) => r.json);
}
/** Only live tasks count against capacity. Only this bot's queue can be claimed. */
export async function dispatchTasks(this: Context, botId: string): Promise<TaskRecord[]> {
  const rows = await this.query<{ json: TaskRecord }>(
    `SELECT json FROM tasks WHERE json->>'status' IN ('dispatching','running')
     OR (bot_id=$1 AND json->>'status'='queued') ORDER BY created_at,seq`,
    [botId],
  );
  return rows.map((row) => row.json);
}
export async function recentTasks(
  this: Context,
  botId: string,
  limit = 100,
): Promise<TaskRecord[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid task page size');
  return (
    await this.query<{ json: TaskRecord }>(
      'SELECT json FROM (SELECT created_at,seq,json FROM tasks WHERE bot_id=$1 ORDER BY created_at DESC,seq DESC LIMIT $2) recent ORDER BY created_at,seq',
      [botId, limit],
    )
  ).map((row) => row.json);
}
export async function task(this: Context, id: string): Promise<TaskRecord> {
  const [r] = await this.query<{ json: import('../../shared/contracts/entities.ts').TaskRecord }>(
    'SELECT json FROM tasks WHERE id=$1',
    [id],
  );
  if (!r) throw new Error('Task not found');
  return r.json;
}
export async function saveTask(this: Context, t: TaskRecord): Promise<TaskRecord> {
  return this.transaction(async () => {
    const [previous] = await this.query<{
      json: import('../../shared/contracts/entities.ts').TaskRecord;
    }>('SELECT json FROM tasks WHERE id=$1', [t.id]);
    if (
      previous?.json.modelConfiguration &&
      (!isDeepStrictEqual(previous.json.modelConfiguration, t.modelConfiguration) ||
        previous.json.legacyModelConfiguration !== t.legacyModelConfiguration)
    )
      throw new Error('Task model snapshot is immutable');
    if (previous?.json.deletedAt) throw new Error('Task was deleted');
    if (
      previous?.json.toolPolicy &&
      (!isDeepStrictEqual(previous.json.toolPolicy, t.toolPolicy) ||
        previous.json.configVersion !== t.configVersion)
    )
      throw new Error('Task tool policy snapshot is immutable');
    await this.query(
      'INSERT INTO tasks(id,bot_id,created_at,json) VALUES ($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET json=excluded.json',
      [t.id, t.botId, t.createdAt, t],
    );
    return t;
  });
}
export async function requestedTask(
  this: Context,
  botId: string,
  requestId: string | undefined,
  parentId: string | null = null,
): Promise<TaskRecord | null> {
  if (requestId === undefined) return null;
  text(requestId, 'Request ID', 100);
  const [previous] = await this.query<{ task_id: string }>(
    'SELECT task_id FROM requests WHERE id=$1',
    [requestId],
  );
  if (!previous) return null;
  const task = await this.task(previous.task_id);
  if (task.botId !== botId || task.parentId !== parentId)
    throw new Error('Request ID belongs to another task context');
  return task;
}
export async function createTask(
  this: Context,
  botId: string,
  prompt: string,
  {
    artifactIds = [],
    parentId = null,
    requestId,
    authorization,
    replyToId = null,
  }: {
    artifactIds?: string[];
    parentId?: string | null;
    requestId?: string;
    authorization?: Authorization;
    replyToId?: string | null;
  } = {},
) {
  return this.transaction(async () => {
    const bot = await this.bot(botId);
    prompt = text(prompt, 'Task');
    artifactIds = await this.validateArtifactIds(artifactIds);
    const parent = parentId ? await this.task(parentId) : null;
    if (parent) await this.bot(parent.botId);
    const auth = parent?.authorization || authorization;
    if (
      parent?.authorization &&
      authorization &&
      (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
        (key) => parent.authorization?.[key] !== authorization[key],
      )
    )
      throw new Error('Handoff authorization must match its parent');
    let trustedAuthorization: Authorization | undefined;
    if (auth) {
      if (
        typeof auth.userId !== 'string' ||
        typeof auth.workspaceId !== 'string' ||
        !Number.isSafeInteger(auth.authorizationVersion) ||
        auth.authorizationVersion < 1
      )
        throw new Error('Invalid task authorization');
      trustedAuthorization = {
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        authorizationVersion: auth.authorizationVersion,
      };
    }
    if (this.tenantScoped) {
      if (!trustedAuthorization || trustedAuthorization.workspaceId !== this.workspaceId)
        throw new Error('Task authorization must match its workspace');
      await this.assertMembership(trustedAuthorization);
    }
    const previous = await this.requestedTask(botId, requestId, parentId);
    if (previous) {
      if (
        trustedAuthorization &&
        (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
          (key) => previous.authorization?.[key] !== trustedAuthorization[key],
        )
      )
        throw new Error('Request ID belongs to a different authorization version');
      return previous;
    }
    const replyTo =
      replyToId === null ? undefined : quoteMessage(await this.chatMessage(botId, replyToId));
    if (
      (await this.tasks(botId)).filter((t) =>
        ['queued', 'dispatching', 'running'].includes(t.status),
      ).length >= 8
    )
      throw new Error('This bot already has 8 pending tasks');
    if (parent && (parent.botId === botId || parent.depth >= 3))
      throw new Error('Handoff requires another bot and a maximum depth of 3');
    if (parent && (await this.tasks()).filter((t) => t.rootId === parent.rootId).length >= 8)
      throw new Error('This task has reached its 8-task team budget');
    const toolPolicy = snapshotToolPolicy(bot),
      configVersion = createHash('sha256')
        .update(JSON.stringify({ instructions: bot.instructions || '', toolPolicy }))
        .digest('hex');
    const id = randomUUID(),
      task = {
        id,
        botId,
        prompt,
        artifactIds,
        parentId,
        rootId: parent?.rootId || id,
        depth: parent ? parent.depth + 1 : 0,
        createdAt: Date.now(),
        status: 'queued',
        result: null,
        modelConfiguration: qualifiedSelection(
          normalizeModelSelection(bot.modelSelection ?? (await this.modelSettings()).effective),
          this.modelCatalog,
        ),
        toolPolicy,
        configVersion,
        ...(trustedAuthorization ? { authorization: trustedAuthorization } : {}),
        ...(replyTo ? { replyTo } : {}),
      };
    await this.saveTask(task);
    if (requestId)
      await this.query('INSERT INTO requests(id,task_id) VALUES ($1,$2)', [requestId, id]);
    await this.chat(botId, parent ? 'handoff' : 'user', prompt, {
      taskId: id,
      fromBotId: parent?.botId,
      artifactIds,
      ...(replyTo ? { replyTo } : {}),
      ...(!parent && requestId ? { clientRequestId: requestId } : {}),
    });
    if (parent)
      await this.chat(
        parent.botId,
        'handoff',
        `Sent work to ${(await this.bot(botId)).name}: ${prompt}`,
        { taskId: parent.id, childTaskId: id, toBotId: botId, artifactIds },
      );
    return task;
  });
}
export async function finishTask(
  this: Context,
  id: string,
  status: string,
  result: unknown,
): Promise<TaskRecord> {
  return this.transaction(async () => {
    const task = await this.task(id);
    if (!['dispatching', 'running'].includes(task.status)) return task;
    task.status = status;
    const rawResult = String(result).slice(0, 40000);
    task.result = joinedReplyText(rawResult);
    task.finishedAt = Date.now();
    if (task.recovery?.pending) task.recovery = { ...task.recovery, status: 'blocked' };
    const reply = task.partialReply;
    const replySaved =
      reply &&
      (
        await this.query<{ id: string }>('SELECT id FROM chats WHERE bot_id=$1 AND id=$2', [
          task.botId,
          reply.id,
        ])
      ).length > 0;
    const replyWasComplete = reply?.state === 'complete';
    if (reply) reply.state = status === 'completed' ? 'complete' : 'interrupted';
    await this.saveTask(task);
    const artifactIds = (await this.artifacts()).filter((a) => a.taskId === id).map((a) => a.id);
    if (status === 'completed') {
      // A worker may return plain joined text after publishing authored boundaries.
      const rawReply =
        reply && joinedReplyText(reply.text) === task.result ? reply.text : rawResult;
      const existingCommentary =
        replySaved && replyWasComplete && joinedReplyText(reply?.text ?? '') !== task.result;
      await persistReplyParts(this, task, rawReply, {
        baseId: reply && !existingCommentary ? reply.id : `reply-${task.id}-final`,
        state: 'complete',
        artifactIds,
        allowReplace: !!task.recovery,
      });
      await recordSharedOnboardingReply(this, task);
    } else {
      if (reply?.text && (!replySaved || !replyWasComplete))
        await persistReplyParts(this, task, reply.text, {
          baseId: reply.id,
          state: 'interrupted',
          allowReplace: !!task.recovery,
        });
      await this.chat(task.botId, 'system', task.result, { taskId: id, artifactIds });
    }
    if (!task.parentId && ['completed', 'failed'].includes(status))
      await enqueueNotification(this, {
        id: `task:${task.id}:${task.recovery?.resumeCount ?? 0}`,
        botId: task.botId,
        kind: status === 'completed' ? 'task-completed' : 'task-failed',
        hasReply: status === 'completed' && !!task.result.trim(),
      });
    if (task.parentId) {
      const parent = await this.task(task.parentId);
      const available = (await this.bots()).some((bot) => bot.id === parent.botId);
      if (available)
        await this.chat(
          parent.botId,
          'handoff-result',
          `${(await this.bot(task.botId)).name} ${status}:\n\n${task.result}`,
          { taskId: parent.id, childTaskId: id, fromBotId: task.botId, artifactIds },
        );
    }
    return task;
  });
}
