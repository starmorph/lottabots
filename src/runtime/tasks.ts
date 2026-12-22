import { assertMultiplayerArtifacts } from './multiplayer-isolation.ts';
import { assertQualifiedTask } from '../providers/catalog.ts';
import { taskModel } from '../providers/configuration.ts';
import { randomUUID } from 'node:crypto';
import { pendingActionFailure } from './task-failure.ts';
import type { BotRecord, TaskRecord } from '../../shared/contracts/entities.ts';
import { effectiveToolPolicy } from '../../shared/contracts/tool-capability.ts';
import { queuedTasks } from '../../shared/contracts/task-queue.ts';
import { isInteger, isRecord } from '../../shared/contracts/validation.ts';
import { stringValue, workerInput } from '../input.ts';
import { isModelFailureKind, modelFailureMessage } from '../providers/model-failure.ts';
import {
  assertNotQuarantined,
  initialRecovery,
  recoveryHash,
  recoveryTurnDecision,
  recoveryModelConfiguration,
  TASK_LIFETIME_MS,
  taskDeadlineExpired,
} from '../recovery/service.ts';
import type { Store } from '../store.ts';
import { text } from '../store.ts';
import type { RuntimeConfig, RuntimeDeps } from '../runtime-types.ts';
import { RuntimeGuard } from './guard.ts';
import type { TaskWorkspaces } from './task-workspaces.ts';

type TaskStore = Pick<
  Store,
  | 'bot'
  | 'artifact'
  | 'bots'
  | 'createTask'
  | 'dispatchTasks'
  | 'event'
  | 'finishTask'
  | 'requestedTask'
  | 'receipt'
  | 'saveBot'
  | 'saveTask'
  | 'task'
  | 'tasks'
>;
type TaskDependencies = {
  store: TaskStore;
  config: Pick<RuntimeConfig, 'agentConfigured' | 'executionEnabled' | 'tenantScope'>;
  guard: RuntimeGuard;
  isClosing: () => boolean;
  dispatch: RuntimeDeps['dispatch'];
  assertMembership: () => Promise<unknown>;
  authorizeMultiplayer?: (bot: BotRecord, task?: TaskRecord) => Promise<void>;
  authorizeRoutine: (task: TaskRecord) => Promise<unknown>;
  workspaces: Pick<
    TaskWorkspaces,
    'busy' | 'authorize' | 'canReplay' | 'current' | 'pause' | 'complete' | 'acknowledgementFailure'
  >;
  resultFailure: (task: TaskRecord, input: Record<string, unknown>) => Promise<string | undefined>;
};

export class TaskRuntime {
  private readonly pumping = new Map<string, Promise<void>>();
  private readonly store: TaskStore;
  private readonly config: TaskDependencies['config'];
  private readonly workspaces: TaskDependencies['workspaces'];
  private readonly dependencies: TaskDependencies;
  constructor(dependencies: TaskDependencies) {
    this.dependencies = dependencies;
    this.store = dependencies.store;
    this.config = dependencies.config;
    this.workspaces = dependencies.workspaces;
  }
  private async authorizeMultiplayer(bot: BotRecord, task?: TaskRecord) {
    if (task) await assertMultiplayerArtifacts(this.store, bot, task.artifactIds);
    if (!bot.multiplayerExecution) return;
    if (!this.dependencies.authorizeMultiplayer)
      throw new Error('Shared bot execution authorization is unavailable');
    await this.dependencies.authorizeMultiplayer(bot, task);
  }
  private get closing() {
    return this.dependencies.isClosing();
  }
  private atomic<T>(fn: () => Promise<T>): Promise<T> {
    return this.dependencies.guard.run(fn, 'read');
  }
  async drain(botId?: string) {
    await Promise.allSettled(
      botId ? [this.pumping.get(botId) ?? Promise.resolve()] : this.pumping.values(),
    );
  }
  submit(...args: Parameters<TaskRuntime['submitOnce']>) {
    return this.dependencies.guard.run(() => this.submitOnce(...args));
  }
  claimRun(...args: Parameters<TaskRuntime['claimRunOnce']>) {
    return this.dependencies.guard.run(() => this.claimRunOnce(...args));
  }
  authorizeRun(...args: Parameters<TaskRuntime['authorizeRunOnce']>) {
    return this.dependencies.guard.run(() => this.authorizeRunOnce(...args));
  }
  finishRun(...args: Parameters<TaskRuntime['finishRunOnce']>) {
    return this.dependencies.guard.run(() => this.finishRunOnce(...args));
  }
  pause(...args: Parameters<TaskRuntime['pauseOnce']>) {
    return this.dependencies.guard.run(() => this.pauseOnce(...args), 'pause');
  }
  resume(...args: Parameters<TaskRuntime['resumeOnce']>) {
    return this.dependencies.guard.run(() => this.resumeOnce(...args));
  }
  sendNow(...args: Parameters<TaskRuntime['sendNowOnce']>) {
    return this.dependencies.guard.run(() => this.sendNowOnce(...args));
  }
  private async submitOnce(
    botId: string,
    prompt: string,
    options: Parameters<Store['createTask']>[2] = {},
  ) {
    if (!this.config.agentConfigured)
      throw new Error('Configure a model provider before sending tasks');
    if (this.closing) throw new Error('App is stopping');
    const bot = await this.store.bot(botId);
    await this.authorizeMultiplayer(bot);
    await assertMultiplayerArtifacts(this.store, bot, options.artifactIds ?? []);
    // A replay acknowledges the original submission only. In particular it
    // must not undo a later takeover or discard work submitted since then.
    const previous = await this.store.requestedTask(
      botId,
      options.requestId,
      options.parentId ?? null,
    );
    if (previous) return previous;
    // Only a fresh message from the user wakes a paused bot. Handoffs use
    // createTask directly and keep the recipient's pause state unchanged.
    const replacing = bot.paused && !options.parentId;
    const waiting = replacing
      ? (await this.store.tasks(botId)).filter((t: { status: string }) => t.status === 'queued')
      : [];
    for (const task of waiting)
      await this.store.saveTask({
        ...task,
        status: 'cancelled',
        finishedAt: Date.now(),
        cancelReason: 'Replaced by a new message from you.',
      });
    // submit is atomic: invalid input or attachment IDs roll back cancellations
    // and leave the bot paused, even when its old queue was already full.
    const task = await this.store.createTask(botId, prompt, {
      ...options,
      ...(this.config.tenantScope ? { authorization: this.config.tenantScope } : {}),
    });
    for (const old of waiting)
      await this.store.saveTask({
        ...(await this.store.task(old.id)),
        supersededByTaskId: task.id,
      });
    if (replacing) await this.store.saveBot({ ...bot, paused: false });
    if (waiting.length)
      await this.store.event(
        botId,
        'system',
        `Replaced ${waiting.length} waiting request${waiting.length === 1 ? '' : 's'} with your new message.`,
      );
    return task;
  }
  async pump(botId: string): Promise<void> {
    if (this.pumping.has(botId)) return this.pumping.get(botId);
    const work = this.pumpOnce(botId);
    this.pumping.set(botId, work);
    try {
      await work;
    } finally {
      this.pumping.delete(botId);
    }
  }
  private async pumpOnce(botId: string): Promise<void> {
    if (this.config.executionEnabled === false) return;
    try {
      await this.dependencies.assertMembership();
      const task = await this.atomic(async () => {
        if (this.closing) return;
        const bot = await this.store.bot(botId);
        if (bot.paused) return;
        // A delivered old action must drain before new work can claim control.
        if (this.workspaces.busy(botId)) return;
        const tasks = await this.store.dispatchTasks(botId);
        const live = tasks.filter(liveTask);
        if (this.config.tenantScope && live.length >= 3) return;
        if (live.some((task) => task.botId === botId)) return;
        const [queued] = queuedTasks(tasks);
        if (!queued) return;
        {
          const sourceBotId = bot.multiplayerExecution?.sourceBotId ?? bot.id;
          const siblings = new Set(
            (await this.store.bots())
              .filter(
                (candidate) =>
                  candidate.id === sourceBotId ||
                  candidate.multiplayerExecution?.sourceBotId === sourceBotId,
              )
              .map((candidate) => candidate.id),
          );
          if (live.some((candidate) => siblings.has(candidate.botId))) return;
          if ([...siblings].some((id) => this.workspaces.busy(id))) return;
        }
        assertNotQuarantined(queued);
        if (
          this.config.tenantScope &&
          (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
            (key) => queued.authorization?.[key] !== this.config.tenantScope?.[key],
          )
        ) {
          await this.store.saveTask({
            ...queued,
            status: 'cancelled',
            finishedAt: Date.now(),
            cancelReason: 'Bot Hub authorization changed',
          });
          return;
        }
        try {
          await this.authorizeMultiplayer(await this.store.bot(botId), queued);
          effectiveToolPolicy(queued, await this.store.bot(botId));
          await this.dependencies.authorizeRoutine(queued);
        } catch (error) {
          await this.store.saveTask({
            ...queued,
            status: 'cancelled',
            finishedAt: Date.now(),
            cancelReason: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        const startedAt = Date.now();
        const task = {
          ...queued,
          ...(this.config.tenantScope ? { authorization: this.config.tenantScope } : {}),
          status: 'dispatching',
          attemptId: randomUUID(),
          executionId: null,
          sessionId: null,
          desktopEpoch: null,
          startedAt,
          executionDeadlineAt: startedAt + TASK_LIFETIME_MS,
        };
        await this.store.saveTask(task);
        return task;
      });
      if (!task || this.closing) return;
      try {
        const workflowId = await this.dependencies.dispatch('run-bot', task.id, task.attemptId);
        await this.atomic(async () => {
          await this.store.saveTask({ ...(await this.store.task(task.id)), workflowId });
        });
      } catch {
        // A late failure for an older task cannot pause a newer request.
        await this.atomic(async () => {
          const current = await this.store.task(task.id);
          if (liveTask(current) && current.attemptId === task.attemptId)
            await this.pause(
              botId,
              'Task dispatch was not confirmed. It was interrupted and will not be retried automatically.',
            );
        });
      }
    } catch (error) {
      await this.atomic(async () => {
        const bot = (await this.store.bots()).find((bot) => bot.id === botId);
        if (!bot) return;
        await this.store.event(
          botId,
          'error',
          error instanceof Error ? error.message : String(error),
        );
        await this.store.saveBot({ ...bot, paused: true });
      });
    }
  }
  private async claimRunOnce(taskId: string, value: unknown) {
    const input = workerInput(value);
    text(input.executionId, 'Execution ID', 100);
    const executionId = stringValue(input.executionId);
    let task = await this.store.task(taskId);
    await this.authorizeMultiplayer(await this.store.bot(task.botId), task);
    assertNotQuarantined(task);
    if (
      this.config.tenantScope &&
      (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
        (key) => task.authorization?.[key] !== this.config.tenantScope?.[key],
      )
    )
      throw new Error('Bot Hub authorization changed');
    if (task.attemptId !== input.attemptId) throw new Error('Task attempt is stale');
    const savedModel = task.modelConfiguration ?? task.recovery?.modelConfiguration;
    if (savedModel?.intensity !== undefined && input.modelSettingsVersion !== 2)
      throw new Error('Worker does not support this task model intensity');
    if (savedModel?.executionProfile) {
      if (input.executionProfileVersion !== 1)
        throw new Error('Worker does not support this task execution profile');
      assertQualifiedTask(savedModel);
    }
    if (
      input.durable === true ||
      input.modelConfiguration !== undefined ||
      task.recovery ||
      input.recoveryTurn !== undefined
    ) {
      const configuration = taskModel(task);
      const declared =
        input.modelConfiguration === undefined
          ? configuration
          : recoveryModelConfiguration(input.modelConfiguration);
      if (
        recoveryHash(declared) !== recoveryHash(configuration) ||
        (task.recovery && task.recovery.modelFingerprint !== recoveryHash(configuration))
      ) {
        if (liveTask(task) && task.recovery) {
          await this.store.saveTask({
            ...task,
            recovery: { ...task.recovery, status: 'configuration-changed' },
          });
          await this.pause(
            task.botId,
            'The model provider or configuration changed. Send a new task; saved work was not replayed.',
          );
          return { settled: { done: true, blocked: true } };
        }
        throw new Error('Model configuration changed; send a new task');
      }
      if (!task.recovery) task = { ...task, recovery: initialRecovery(configuration) };
    }
    if (task.attemptId === input.attemptId && liveTask(task) && taskDeadlineExpired(task)) {
      await this.pause(
        task.botId,
        'The task reached its execution time limit. Confirmed work is saved; no operation was replayed.',
      );
      return { settled: { done: true, blocked: true } };
    }
    if (input.recoveryTurn !== undefined) {
      effectiveToolPolicy(task, await this.store.bot(task.botId));
      if (task.status === 'running') {
        if (this.closing || (await this.store.bot(task.botId)).paused)
          throw new Error('Task recovery is unavailable');
        await this.dependencies.authorizeRoutine(task);
      }
      const decision = recoveryTurnDecision(task, input.recoveryTurn);
      if (decision === 'completed') {
        if (!this.workspaces.canReplay(task)) return { settled: { done: true, blocked: true } };
        return { settled: { done: true, text: task.result } };
      }
      if (decision === 'blocked') {
        await this.pause(
          task.botId,
          'An operation outcome is uncertain. This task needs inspection and will not be replayed.',
        );
        return { settled: { done: true, blocked: true } };
      }
      if (task.status === 'running') await this.workspaces.authorize(task);
      if (decision === 'replayed') return { settled: { done: false } };
      if (task.status === 'running') {
        await this.store.saveTask({ ...task, executionId });
        return { ok: true };
      }
    }

    if (
      this.closing ||
      task.status !== 'dispatching' ||
      task.attemptId !== input.attemptId ||
      task.executionId ||
      (await this.store.bot(task.botId)).paused
    )
      throw new Error('Task is stale or already claimed');
    effectiveToolPolicy(task, await this.store.bot(task.botId));
    await this.store.saveTask({ ...task, status: 'running', executionId });
    return { ok: true };
  }
  private async authorizeRunOnce(taskId: string, value: unknown): Promise<TaskRecord> {
    const input = workerInput(value);
    await this.dependencies.assertMembership();
    const task = await this.store.task(taskId);
    await this.authorizeMultiplayer(await this.store.bot(task.botId), task);
    assertNotQuarantined(task);
    if (
      this.config.tenantScope &&
      (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
        (key) => task.authorization?.[key] !== this.config.tenantScope?.[key],
      )
    )
      throw new Error('Bot Hub authorization changed');
    if (
      this.closing ||
      task.status !== 'running' ||
      !task.attemptId ||
      task.attemptId !== input.attemptId ||
      !task.executionId ||
      task.executionId !== input.executionId ||
      (await this.store.bot(task.botId)).paused
    )
      throw new Error('Task no longer owns this execution');
    if (taskDeadlineExpired(task)) throw new Error('Task execution time limit reached');
    effectiveToolPolicy(task, await this.store.bot(task.botId));
    await this.dependencies.authorizeRoutine(task);
    return task;
  }
  private async finishRunOnce(
    taskId: string,
    value: unknown,
  ): Promise<{ ignored: boolean; ok?: undefined } | { ok: boolean; ignored?: undefined }> {
    let input = workerInput(value);
    const task = await this.store.task(taskId);
    await this.authorizeMultiplayer(await this.store.bot(task.botId), task);
    assertNotQuarantined(task);
    if (
      task.status !== 'running' ||
      task.attemptId !== input.attemptId ||
      task.executionId !== input.executionId
    )
      return { ignored: true };
    try {
      effectiveToolPolicy(task, await this.store.bot(task.botId));
    } catch {
      await this.store.finishTask(
        taskId,
        'interrupted',
        'Tool access changed. This task was not replayed.',
      );
      return { ignored: true };
    }
    if (!this.workspaces.current(task)) return { ignored: true };
    const acknowledgementFailure = await this.workspaces.acknowledgementFailure(task, input);
    const modelFailure = input.modelFailure;
    const durableResultFailure = await this.dependencies.resultFailure(task, input);
    if (
      input.error === true &&
      task.recovery?.pending?.startsWith('model:') &&
      isRecord(modelFailure) &&
      isModelFailureKind(modelFailure.kind) &&
      Object.keys(modelFailure).every((key) => key === 'kind' || key === 'httpStatus') &&
      (modelFailure.httpStatus === undefined ||
        (isInteger(modelFailure.httpStatus) &&
          modelFailure.httpStatus >= 100 &&
          modelFailure.httpStatus <= 599))
    ) {
      const description =
        modelFailure.kind === 'http' && [401, 403].includes(Number(modelFailure.httpStatus))
          ? 'Model authorization failed.'
          : modelFailure.kind === 'http' && modelFailure.httpStatus === 429
            ? 'The model provider rate limited the request.'
            : modelFailureMessage(modelFailure.kind);
      input = {
        ...input,
        error: true,
        text:
          description +
          (modelFailure.httpStatus === undefined ? '' : ` (HTTP ${modelFailure.httpStatus})`) +
          ' Completed work was kept. No further tools were run.',
      };
    } else if (durableResultFailure) input = { ...input, error: true, text: durableResultFailure };
    else if (acknowledgementFailure)
      input = { ...input, error: true, text: acknowledgementFailure };
    else if (task.recovery?.pending)
      input = {
        ...input,
        error: true,
        text: task.recovery.pending.startsWith('model:')
          ? 'The model request failed or its response could not be saved. No further tools were run. Send a new message to try again.'
          : (await pendingActionFailure(this.store, task, input.operationFailure))!,
      };
    await this.store.finishTask(taskId, input.error ? 'failed' : 'completed', input.text);
    await this.workspaces.complete(task);
    if (input.error)
      await this.store.saveBot({ ...(await this.store.bot(task.botId)), paused: true });
    return { ok: true };
  }
  private async pauseOnce(
    botId: string,
    message = 'Paused for your control. Send a new task to continue this work.',
  ): Promise<void> {
    this.workspaces.pause(botId);
    const bot = await this.store.bot(botId);
    if (!bot.paused) await this.store.saveBot({ ...bot, paused: true });
    for (const t of (await this.store.tasks(botId)).filter(liveTask))
      await this.store.finishTask(t.id, 'interrupted', message);
  }
  /**
   * Stops current work like a user cancel, then runs this waiting message next.
   * Interrupted work is never replayed; already-delivered actions may have completed.
   */
  private async sendNowOnce(taskId: string): Promise<TaskRecord> {
    const task = await this.store.task(taskId);
    if (task.parentId) throw new Error('Only your own waiting messages can be sent now');
    // A replayed request for a message that already started acknowledges it.
    if (liveTask(task)) return task;
    if (task.status !== 'queued') throw new Error('This message is no longer waiting');
    assertNotQuarantined(task);
    const bot = await this.store.bot(task.botId);
    await this.authorizeMultiplayer(bot, task);
    if ((await this.store.tasks(task.botId)).some(liveTask))
      await this.pauseOnce(
        task.botId,
        'Stopped so your next message could start. Already-delivered actions may have completed.',
      );
    await this.store.saveTask({ ...(await this.store.task(taskId)), sendNowAt: Date.now() });
    await this.store.saveBot({ ...(await this.store.bot(task.botId)), paused: false });
    return this.store.task(taskId);
  }
  private async resumeOnce(botId: string): Promise<void> {
    await this.authorizeMultiplayer(await this.store.bot(botId));
    await this.store.saveBot({ ...(await this.store.bot(botId)), paused: false });
  }
}

const liveTask = (task: TaskRecord) => ['dispatching', 'running'].includes(task.status);
