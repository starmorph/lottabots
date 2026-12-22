import { assertMultiplayerArtifacts } from './multiplayer-isolation.ts';
import { onboardingContext } from '../onboarding/service.ts';
import { onboardingWorkerSnapshot } from '../onboarding/worker-snapshot.ts';
import { sharedTools } from '../../shared/contracts/execution-profile.ts';
import { taskModel } from '../providers/configuration.ts';
import { messageContext } from '../../shared/contracts/message.ts';
import { orderQueuedPrompts } from '../../shared/contracts/task-queue.ts';
import { recentCommandResults } from './command-output.ts';
import { effectiveToolPolicy } from '../../shared/contracts/tool-capability.ts';
import { isInteger, record } from '../../shared/contracts/validation.ts';
import { stringValue, workerInput } from '../input.ts';
import type { Lab } from '../lab.ts';
import { usageReport } from '../providers/model-usage.ts';
import { assertNotQuarantined, recoveryHash } from '../recovery/service.ts';
type Context = Pick<
  Lab,
  | 'authorizeRun'
  | 'store'
  | 'session'
  | 'authorizeTask'
  | 'notes'
  | 'routines'
  | 'credentials'
  | 'connections'
  | 'config'
>;
export async function taskContext(this: Context, taskId: string, value: unknown) {
  const input = workerInput(value);
  const task = await this.authorizeRun(taskId, input),
    bot = await this.store.bot(task.botId);
  const s = task.sessionId ? this.session(task.sessionId) : null;
  if (s) await this.authorizeTask(s, taskId, task.desktopEpoch);
  await assertMultiplayerArtifacts(this.store, bot, task.artifactIds);
  const onboarding =
    bot.multiplayerExecution || bot.templateId !== 'onboarding'
      ? undefined
      : await onboardingContext(this.store, bot.id, this.config.tenantScope);
  // Only the authorized projection may cross the worker boundary. The durable
  // record can retain evidence for resources that are no longer visible.
  const agentBot = { ...bot };
  const driveFilesAvailable =
    !bot.multiplayerExecution &&
    s?.projectDriveId &&
    s.workspaceReady &&
    !s.stopped &&
    s.botId === bot.id;
  delete agentBot.onboarding;
  return {
    ...(onboarding === undefined ? {} : { onboarding: onboardingWorkerSnapshot(onboarding) }),
    ...(driveFilesAvailable ? { driveFilesAvailable: true } : {}),
    mode: 'agent',
    codingAgent: sharedTools(task)
      ? ('builtin' as const)
      : taskModel(task).provider === 'openai'
        ? ('codex' as const)
        : taskModel(task).provider === 'anthropic'
          ? ('claude_code' as const)
          : undefined,
    stopped: false,
    enabledTools: effectiveToolPolicy(task, bot).filter(
      (id) =>
        id !== 'web_search' ||
        !sharedTools(task) ||
        Boolean(process.env.BRAVE_SEARCH_API_KEY?.trim()),
    ),
    epoch: task.desktopEpoch ?? 0,
    desktop:
      task.computerRequest && s?.computerRequested ? { ...s.public(), stopped: s.stopped } : null,
    workspace: s
      ? {
          id: s.id,
          sandboxId: s.sandboxId,
          ready: !!s.workspaceReady,
          stopped: s.stopped,
          status: s.status,
        }
      : null,
    skills: await this.store.skills(task.botId),
    bot: agentBot,
    prompt: task.prompt,
    task,
    notes: (await this.notes.list(task.botId)).notes,
    reminders: { deliveryEnabled: !bot.multiplayerExecution, defaultTimeZone: 'Europe/Paris' },
    routines: {
      automaticRunsEnabled: !bot.multiplayerExecution && this.routines.automaticRunsEnabled,
      defaultTimeZone: 'Europe/Paris',
    },
    sandboxCredentials: bot.multiplayerExecution
      ? []
      : await this.credentials.agentAccess(task.botId),
    connectorTools:
      !bot.multiplayerExecution && this.connections
        ? await this.connections.toolsForBot(task.botId, this.config.tenantScope)
        : [],
    teammates: bot.multiplayerExecution
      ? []
      : (await this.store.bots())
          .filter((peer) => !peer.multiplayerExecution)
          .map(({ id, name }) => ({ id, name })),
    history: await conversationHistory(this, task.botId, taskId),
    recentCommandResults: await recentCommandResults.call(this, task),
    attachments: await Promise.all(task.artifactIds.map((id: string) => this.store.artifact(id))),
  };
}
export async function taskEvent(
  this: Context,
  taskId: string,
  value: unknown,
): Promise<{ ok: boolean }> {
  const input = workerInput(value);
  // Usage is accounting for a request already sent, not permission for a new
  // effect. Retain it after a tool revocation using the original worker fence.
  const task =
    input.kind === 'usage' ? await this.store.task(taskId) : await this.authorizeRun(taskId, input);
  assertNotQuarantined(task);
  if (input.kind === 'usage') {
    if (
      !task.attemptId ||
      task.attemptId !== input.attemptId ||
      !task.executionId ||
      task.executionId !== input.executionId
    )
      throw new Error('Model usage worker is stale');
    if (
      this.config.tenantScope &&
      (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
        (key) => task.authorization?.[key] !== this.config.tenantScope?.[key],
      )
    )
      throw new Error('Bot Hub authorization changed');
  } else if (task.sessionId)
    await this.authorizeTask(this.session(task.sessionId), taskId, task.desktopEpoch);
  if (input.kind === 'usage') {
    const metadata = record(input.metadata),
      turn = metadata.turn;
    if (!isInteger(turn) || turn < 0 || turn >= 40) throw new Error('Invalid model usage turn');
    const modelAttempt = metadata.modelAttempt === undefined ? 0 : metadata.modelAttempt;
    if (!isInteger(modelAttempt) || modelAttempt < 0 || modelAttempt > 2)
      throw new Error('Invalid model request attempt');
    const codingCallId = metadata.codingCallId;
    if (codingCallId !== undefined) {
      if (
        typeof codingCallId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,150}$/.test(codingCallId) ||
        turn >= 30 ||
        modelAttempt !== 0 ||
        !sharedTools(task)
      )
        throw new Error('Invalid coding usage receipt');
      const operation = await this.store.skillOperation(taskId, codingCallId);
      if (
        !operation ||
        operation.name !== 'coding_agent' ||
        operation.attemptId !== input.attemptId ||
        operation.executionId !== input.executionId
      )
        throw new Error('Coding usage worker is stale');
    }
    const usage = usageReport(metadata.usage),
      key =
        codingCallId !== undefined
          ? `${task.attemptId}:coding:${codingCallId}:${turn}`
          : `${task.attemptId}:${turn}${modelAttempt ? `:${modelAttempt}` : ''}`,
      previous = task.modelUsage?.[key];
    if (previous && recoveryHash(previous) !== recoveryHash(usage))
      throw new Error('Model usage receipt changed');
    if (!previous)
      await this.store.saveTask({ ...task, modelUsage: { ...task.modelUsage, [key]: usage } });
  } else if (input.kind === 'reply') await this.store.updateReply(task, input.text, input.metadata);
  else
    await this.store.event(task.botId, stringValue(input.kind, 'Event kind'), input.text, {
      ...record(input.metadata),
      taskId: task.id,
    });
  return { ok: true };
}

/** Prompts still waiting their turn are not history yet; queued prompts sit where their turn began. */
async function conversationHistory(context: Context, botId: string, taskId: string) {
  const tasks = await context.store.tasks(botId),
    waiting = new Set(tasks.filter((task) => task.status === 'queued').map((task) => task.id));
  return orderQueuedPrompts(await context.store.chats(botId, 30), tasks)
    .filter((chat) => chat.taskId !== taskId && !(chat.taskId && waiting.has(chat.taskId)))
    .map(messageContext);
}
