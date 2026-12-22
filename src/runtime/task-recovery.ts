import { checkContinuation } from '../recovery/continuation.ts';
import { agentOnlyWorkspace } from '../recovery/eligibility.ts';
import type { BotRecord, TaskRecord } from '../../shared/contracts/entities.ts';
import { workerInput } from '../input.ts';
import type { Store } from '../store.ts';
import type { RuntimeConfig } from '../runtime-types.ts';
import type { TaskRuntime } from './tasks.ts';
import type { TaskWorkspaces } from './task-workspaces.ts';
import type { RecoveryService } from '../recovery/service.ts';
import { RuntimeGuard } from './guard.ts';

type RecoveryDependencies = {
  store: Pick<Store, 'task' | 'bot' | 'tasks' | 'receipt' | 'saveTask' | 'saveBot' | 'chat'>;
  config: Pick<RuntimeConfig, 'durableResultStorage' | 'tenantScope'>;
  guard: RuntimeGuard;
  authorizeMultiplayer?: (bot: BotRecord, task?: TaskRecord) => Promise<void>;
  authorizeRun: TaskRuntime['authorizeRun'];
  workspaces: Pick<TaskWorkspaces, 'authorize' | 'busy'>;
  recovery: Pick<RecoveryService, 'operate'>;
};
export class TaskRecovery {
  private readonly dependencies: RecoveryDependencies;
  constructor(dependencies: RecoveryDependencies) {
    this.dependencies = dependencies;
  }
  private get store() {
    return this.dependencies.store;
  }
  private get config() {
    return this.dependencies.config;
  }
  taskRecovery(...args: Parameters<TaskRecovery['taskRecoveryOnce']>) {
    return this.dependencies.guard.run(() => this.taskRecoveryOnce(...args));
  }
  resumeTask(...args: Parameters<TaskRecovery['resumeTaskOnce']>) {
    return this.dependencies.guard.run(() => this.resumeTaskOnce(...args));
  }
  checkTaskResume(...args: Parameters<TaskRecovery['checkTaskResumeOnce']>) {
    return this.dependencies.guard.run(() => this.checkTaskResumeOnce(...args));
  }
  private async taskRecoveryOnce(taskId: string, value: unknown, options?: { deliveryVersion: 2 }) {
    const input = workerInput(value);
    const task = await this.dependencies.authorizeRun(taskId, input);
    await this.dependencies.workspaces.authorize(task);
    if (!task.recovery?.modelFingerprint)
      throw new Error('Worker must declare its model configuration when claiming durable work');
    const response = await this.dependencies.recovery.operate(task, input, options);
    if (input.phase === 'load' && this.config.durableResultStorage)
      return {
        ...response,
        journalStorageVersion: 1,
        skillStartVersion: 2,
        ...(task.authorization ? { journalWorkspaceId: task.authorization.workspaceId } : {}),
      };
    return response;
  }
  private async resumeTaskOnce(
    taskId: string,
    { revision }: { revision?: unknown } = {},
  ): Promise<TaskRecord> {
    const task = await this.store.task(taskId),
      bot = await this.checkTaskResume(task, revision);
    const recovery = task.recovery!;
    const resumed: TaskRecord = {
      ...task,
      status: 'queued',
      attemptId: null,
      executionId: null,
      workflowId: null,
      finishedAt: null,
      result: null,
      ...(agentOnlyWorkspace(task)
        ? {
            sessionId: null,
            desktopEpoch: null,
            workspaceRequest: undefined,
            agentWorkspace: undefined,
          }
        : {}),
      recovery: {
        ...recovery,
        status: 'active',
        revision: recovery.revision + 1,
        resumeCount: (recovery.resumeCount || 0) + 1,
      },
    };
    await this.store.saveTask(resumed);
    await this.store.saveBot({ ...bot, paused: false });
    await this.store.chat(
      task.botId,
      'system',
      'Continuing from confirmed saved work. Completed operations will not run again.',
      { taskId },
    );
    return resumed;
  }
  private async checkTaskResumeOnce(task: TaskRecord, revision: unknown): Promise<BotRecord> {
    const bot = await this.store.bot(task.botId);
    if (bot.multiplayerExecution) {
      if (!this.dependencies.authorizeMultiplayer)
        throw new Error('Shared bot execution authorization is unavailable');
      await this.dependencies.authorizeMultiplayer(bot, task);
    }
    return checkContinuation(this.store, task, revision, this.config.tenantScope, (botId) =>
      this.dependencies.workspaces.busy(botId),
    );
  }
}
