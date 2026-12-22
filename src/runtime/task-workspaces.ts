import type { TaskRecord } from '../../shared/contracts/entities.ts';
import type { Session } from '../session.ts';
import type { Store } from '../store.ts';
import { isInteger, isRecord } from '../../shared/contracts/validation.ts';

/** Desktop internals stay here; task execution requests operations, never session maps. */
type WorkspaceDependencies = {
  desktop: (botId: string) => Session | undefined;
  session: (sessionId: string) => Session;
  authorize: (session: Session, taskId: string, epoch?: number | null) => Promise<unknown>;
  store: Pick<Store, 'saveDesktop' | 'skillOperation'>;
};
export class TaskWorkspaces {
  private readonly dependencies: WorkspaceDependencies;
  constructor(dependencies: WorkspaceDependencies) {
    this.dependencies = dependencies;
  }
  busy(botId: string): boolean {
    const s = this.dependencies.desktop(botId);
    // A retired sandbox can no longer execute its old command. Keep the
    // operation record available for late results and inspection.
    if (s?.stopped && s.status === 'stopped' && s.cleanupConfirmed) return false;
    return !!(s?.pending.size || s?.skillBusy || s?.manualActive || s?.manualDraining);
  }
  async authorize(task: TaskRecord) {
    if (task.sessionId)
      await this.dependencies.authorize(
        this.dependencies.session(task.sessionId),
        task.id,
        task.desktopEpoch,
      );
  }
  canReplay(task: TaskRecord): boolean {
    if (!task.sessionId) return true;
    const s = this.dependencies.session(task.sessionId);
    return !s.stopped && s.epoch === task.desktopEpoch;
  }
  current(task: TaskRecord): boolean {
    if (!task.sessionId) return true;
    const s = this.dependencies.session(task.sessionId);
    return (
      !s.stopped &&
      s.mode === 'agent' &&
      s.epoch === task.desktopEpoch &&
      s.activeTaskId === task.id
    );
  }
  pause(botId: string) {
    const s = this.dependencies.desktop(botId);
    if (s && !s.stopped) {
      s.control('human');
      s.agentBusy = false;
      s.activeTaskId = null;
    }
  }
  async complete(task: TaskRecord) {
    if (!task.sessionId) return;
    const s = this.dependencies.session(task.sessionId);
    s.activeTaskId = null;
    s.agentBusy = false;
    s.control('human');
    await this.dependencies.store.saveDesktop(s);
  }
  async acknowledgementFailure(task: TaskRecord, input: Record<string, unknown>) {
    const taskId = task.id;
    const s = task.sessionId ? this.dependencies.session(task.sessionId) : null;

    const failure = input.resultAcknowledgementFailure;
    if (
      input.error === true &&
      s &&
      (!task.recovery?.pending || task.recovery.pending.startsWith('tool:')) &&
      isRecord(failure) &&
      Object.keys(failure).every((key) => key === 'callId' || key === 'httpStatus') &&
      typeof failure.callId === 'string' &&
      /^[a-zA-Z0-9_-]{1,150}$/.test(failure.callId) &&
      (failure.httpStatus === undefined ||
        (isInteger(failure.httpStatus) && failure.httpStatus >= 100 && failure.httpStatus <= 599))
    ) {
      const operation = await this.dependencies.store.skillOperation(taskId, failure.callId);
      if (
        operation &&
        operation.taskId === taskId &&
        operation.attemptId === input.attemptId &&
        operation.executionId === input.executionId &&
        operation.sessionId === s.id &&
        ['running', 'completed', 'failed'].includes(operation.status) &&
        (!s.skillBusy ||
          (s.skillBusy.taskId === taskId && s.skillBusy.callId === failure.callId)) &&
        (operation.status !== 'running' ||
          (s.skillBusy?.taskId === taskId && s.skillBusy.callId === failure.callId))
      )
        return (
          'The command returned a result, but saving it could not be confirmed' +
          (failure.httpStatus === undefined ? '' : ` (HTTP ${failure.httpStatus})`) +
          '. The sandbox was kept and the command was not run again.'
        );
    }
    return undefined;
  }
}
