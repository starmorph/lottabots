import { assignedDrive } from '../project-drives/service.ts';
import { authorizeMultiplayerExecution } from './multiplayer-isolation.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import { effectiveToolPolicy, toolCapability } from '../../shared/contracts/tool-capability.ts';
import { stringValue, workerInput } from '../input.ts';
import type { Lab } from '../lab.ts';
import { Session } from '../session.ts';
import { text } from '../store.ts';
type WorkspaceRequest = {
  taskId: string;
  attemptId?: string;
  executionId?: string;
  capability?: string;
  purpose?: 'agent';
  reason?: unknown;
};
type Context = Pick<
  Lab,
  | 'credentials'
  | 'sessions'
  | 'stop'
  | 'starting'
  | 'enableComputer'
  | 'startOnce'
  | 'assertExecution'
  | 'deps'
  | 'store'
  | 'closing'
  | 'desktop'
  | 'atomic'
  | 'authorizeRun'
  | 'config'
  | 'wrap'
  | 'latest'
  | 'attachComputer'
  | 'requireTool'
  | 'requestWorkspace'
  | 'session'
  | 'authorizeTask'
  | 'start'
  | 'pause'
  | 'stopping'
  | 'stopOnce'
  | 'authorizeWorkspaceStart'
>;
function assertAgentStartupOwner(s: Session, request?: WorkspaceRequest): void {
  if (
    request?.purpose === 'agent' &&
    !s.workspaceReady &&
    s.createdForTaskId &&
    (s.createdForTaskId !== request.taskId ||
      s.startAuthorization?.attemptId !== request.attemptId ||
      s.startAuthorization?.executionId !== request.executionId)
  )
    throw new Error('Sandbox startup belongs to an earlier execution; stop it before retrying');
}

export async function reconcile(this: Context): Promise<void> {
  for (const s of this.sessions.values())
    if (s.status !== 'stopped' && s.sandboxId) await this.stop(s, false);
}
export async function start(
  this: Context,
  botId: string,
  request?: WorkspaceRequest,
  computer = true,
): Promise<Session> {
  if (this.starting.has(botId)) {
    const s = await this.starting.get(botId)!;
    assertAgentStartupOwner(s, request);
    if (computer) await this.enableComputer(s, request);
    return s;
  }
  const work = this.startOnce(botId, request, computer);
  this.starting.set(botId, work);
  try {
    return await work;
  } finally {
    this.starting.delete(botId);
  }
}
export async function startOnce(
  this: Context,
  botId: string,
  request: WorkspaceRequest | undefined,
  computer: boolean,
): Promise<Session> {
  this.assertExecution();
  await this.deps.assertMembership?.();
  await authorizeMultiplayerExecution(this.deps, await this.store.bot(botId));
  if (this.closing) throw new Error('App is stopping');
  await this.credentials.allocation(botId);
  const old = this.desktop(botId);
  if (old && !['stopped', 'interrupted'].includes(old.status)) {
    assertAgentStartupOwner(old, request);
    if (computer) await this.enableComputer(old, request);
    return old;
  }
  if (old?.sandboxId && old.status !== 'stopped') {
    await this.stop(old, false);
    if (old.status !== 'stopped') throw new Error('Previous sandbox cleanup needs attention');
  }
  const s = await this.atomic(async () => {
    await this.deps.assertMembership?.();
    if (this.closing) throw new Error('App is stopping');
    await authorizeMultiplayerExecution(this.deps, await this.store.bot(botId));
    if (request) {
      const task = await this.authorizeRun(request.taskId, request);
      if (
        request.purpose !== 'agent' &&
        !effectiveToolPolicy(task, await this.store.bot(task.botId)).some(
          (id) => id === request.capability,
        )
      )
        throw new Error('Bot Hub permission was revoked');
    }
    if (
      this.config.tenantScope &&
      [...this.sessions.values()].filter((s) => !s.stopped || s.status === 'cleanup-needed')
        .length >= 3
    )
      throw new Error('This Bot Hub already has 3 active sandboxes');
    if (!this.config.publicUrl?.startsWith('https://'))
      throw new Error('Start with npm run dev, or configure PUBLIC_URL as reachable HTTPS');
    await this.credentials.allocation(botId);
    const s = this.wrap(new Session(this.config.seconds));
    s.botId = botId;
    s.workspaceClaimed = false;
    s.computerRequested = computer;
    this.sessions.set(s.id, s);
    this.latest.set(botId, s.id);
    if (request) {
      s.createdForTaskId = request.taskId;
      s.startAuthorization = {
        attemptId: request.attemptId,
        executionId: request.executionId,
        capability: request.capability,
        ...(request.purpose === 'agent' ? { purpose: 'agent' as const } : {}),
      };
      await this.attachComputer(await this.authorizeRun(request.taskId, request), s);
    }
    await this.store.saveDesktop(s);
    s.event('system', 'Starting this bot’s Render Sandbox…');
    return s;
  });
  try {
    if (s.stopped) return s;
    const run = await this.deps.dispatch('start-workspace', s.id);
    await this.atomic(async () => {
      s.desktopRunId = run;
      await this.store.saveDesktop(s);
    });
  } catch {
    await this.atomic(async () => {
      if (!s.stopped) {
        s.status = 'dispatch-unknown';
        s.event(
          'error',
          'Desktop dispatch was not confirmed. Stop this desktop before retrying; no duplicate will be launched.',
        );
      }
    });
  }
  return s;
}
export async function attachComputer(this: Context, task: TaskRecord, s: Session): Promise<void> {
  if (s.botId !== task.botId || s.stopped || s.pending.size || s.manualActive || s.manualDraining)
    throw new Error('Computer is unavailable or an action is still in flight');
  if (task.sessionId && task.sessionId !== s.id)
    throw new Error('This task already requested another computer');
  if (s.activeTaskId && s.activeTaskId !== task.id)
    throw new Error('Computer belongs to another task');
  if (task.sessionId === s.id) return;
  s.control('agent');
  s.activeTaskId = task.id;
  s.agentBusy = true;
  await this.store.saveTask({ ...task, sessionId: s.id, desktopEpoch: s.epoch });
  await this.store.saveDesktop(s);
}
export async function enableComputer(
  this: Context,
  s: Session,
  request?: WorkspaceRequest,
): Promise<void> {
  if (request)
    await this.requireTool(await this.authorizeRun(request.taskId, request), 'start_computer');
  if (s.stopped) throw new Error('Sandbox ended');
  if (!s.computerRequested) {
    s.computerRequested = true;
    s.status = 'starting';
    await this.store.saveDesktop(s);
    s.event('system', 'Starting the desktop in this bot’s existing sandbox…');
  }
}
export async function requestComputer(this: Context, taskId: string, value: unknown) {
  const input = workerInput(value);
  return this.requestWorkspace(taskId, input, true);
}
export async function requestWorkspace(
  this: Context,
  taskId: string,
  value: unknown,
  computer = false,
  agent = false,
) {
  if (computer && agent) throw new Error('Agent startup cannot request a desktop');
  const raw = workerInput(value),
    input: ReturnType<typeof workerInput> & { callId: string } = {
      ...raw,
      callId: stringValue(raw.callId, 'Tool call ID'),
    };
  const reservation = await this.atomic(async () => {
    const task = await this.authorizeRun(taskId, input);
    text(input.callId, 'Tool call ID', 150);
    let capability: import('../../shared/contracts/tool-capability.ts').CoreToolId = 'computer';
    if (computer) await this.requireTool(task, 'start_computer');
    else if (!agent) {
      const op = await this.store.skillOperation(taskId, input.callId);
      if (
        !op ||
        op.status !== 'reserved' ||
        op.attemptId !== input.attemptId ||
        op.executionId !== input.executionId
      )
        throw new Error('Sandbox requires an authorized skill operation');
      await this.requireTool(task, op.name);
      capability = toolCapability(op.name)!;
    }
    const reason = text(input.reason, 'Sandbox reason', 500);
    if (task.sessionId) {
      const s = this.session(task.sessionId);
      await this.authorizeTask(s, taskId, task.desktopEpoch);
      if (agent) assertAgentStartupOwner(s, { ...input, taskId, purpose: 'agent' });
      if (
        computer &&
        task.computerRequest &&
        task.computerRequest.callId === input.callId &&
        task.computerRequest.reason !== reason
      )
        throw new Error('Computer request ID was reused with different input');
      if (computer) {
        await this.enableComputer(s, { ...input, taskId });
        await this.store.saveTask({
          ...task,
          computerRequest: task.computerRequest || { callId: input.callId, reason },
          ...(task.agentWorkspace
            ? { agentWorkspace: { ...task.agentWorkspace, usedTools: true } }
            : {}),
        });
      }
      return { existing: s.public() };
    }
    if (task.workspaceRequest)
      throw new Error('Sandbox start is pending or uncertain; it will not be repeated');
    await this.store.saveTask({
      ...task,
      workspaceRequest: { callId: input.callId, reason },
      ...(computer ? { computerRequest: { callId: input.callId, reason } } : {}),
    });
    return { botId: task.botId, capability };
  });
  if (reservation.existing) return reservation.existing;
  let s: Session | undefined;
  try {
    const started = await this.start(
      reservation.botId,
      {
        ...input,
        taskId,
        capability: agent ? undefined : reservation.capability,
        purpose: agent ? 'agent' : undefined,
      },
      computer,
    );
    s = started;
    return await this.atomic(async () => {
      const task = await this.authorizeRun(taskId, input);
      await this.attachComputer(task, started);
      if (started.status === 'dispatch-unknown')
        throw new Error('Sandbox dispatch is uncertain; do not retry automatically');
      if (computer) await this.enableComputer(started, { ...input, taskId });
      if (agent) {
        const attached = await this.store.task(taskId);
        await this.store.saveTask({
          ...attached,
          agentWorkspace: {
            sessionId: started.id,
            ready: !!started.workspaceReady && !!started.sandboxId,
            usedTools: false,
          },
        });
      }
      return started.public();
    });
  } catch (error) {
    await this.atomic(async () => {
      const task = await this.store.task(taskId);
      if (
        task.status === 'running' &&
        task.attemptId === input.attemptId &&
        task.executionId === input.executionId
      )
        await this.pause(
          task.botId,
          'Sandbox start was interrupted or uncertain. Inspect it before starting new work.',
        );
    });
    if (s?.createdForTaskId === taskId) await this.stop(s, false);
    throw error;
  }
}
export function ready(this: Context, s: Session, frame: Buffer): void {
  s.frame = frame;
  s.frameAt = Date.now();
  s.frameVersion++;
  if (['starting', 'dispatch-unknown'].includes(s.status)) {
    s.status = 'ready';
    s.event('system', 'Chromium is ready. This bot has its own desktop.');
  }
}
export async function stop(
  this: Context,
  s: Session,
  pause = true,
  interruptedTaskId?: string,
): Promise<void> {
  if (this.stopping.has(s.id)) return this.stopping.get(s.id);
  const work = this.stopOnce(s, pause, interruptedTaskId);
  this.stopping.set(s.id, work);
  try {
    await work;
  } finally {
    this.stopping.delete(s.id);
  }
}
export async function stopOnce(
  this: Context,
  s: Session,
  pause: boolean,
  interruptedTaskId?: string,
): Promise<void> {
  const needed = await this.atomic(async () => {
    if (interruptedTaskId !== undefined) {
      await this.deps.assertMembership?.();
      const task = await this.store.task(interruptedTaskId);
      if (
        this.closing ||
        this.desktop(s.botId) !== s ||
        s.blockingCommandTaskId !== task.id ||
        task.botId !== s.botId ||
        task.sessionId !== s.id ||
        !['interrupted', 'failed', 'cancelled'].includes(task.status) ||
        (await this.store.tasks(s.botId)).some((t) => ['running', 'dispatching'].includes(t.status))
      )
        throw new Error('The sandbox or task changed. Refresh the conversation.');
    }
    if (pause)
      await this.pause(
        s.botId,
        'Sandbox stopped. The current task was interrupted; chat and artifacts are saved.',
      );
    if (s.status === 'stopped') return false;
    s.stop();
    await this.store.saveDesktop(s);
    return true;
  });
  if (!needed) return;
  let terminated = false;
  try {
    if (s.sandboxId) await this.deps.terminate(s.sandboxId);
    terminated = true;
  } catch {
    /* Retain cleanup ID. */
  }
  await this.atomic(async () => {
    s.cleanupConfirmed = terminated && (!!s.sandboxId || s.workspaceClaimed === false);
    s.status = terminated ? 'stopped' : 'cleanup-needed';
    s.event(
      terminated ? 'system' : 'error',
      terminated
        ? 'Desktop stopped. Chat and artifacts are saved.'
        : `Cleanup unconfirmed for ${s.sandboxId}. Stop again to retry cleanup.`,
    );
    await this.store.saveDesktop(s);
  });
}
export async function claim(
  this: Context,
  s: Session,
  {
    kind,
    executionId,
    projectDriveVersion,
  }: { kind: unknown; executionId: unknown; projectDriveVersion?: unknown },
) {
  text(executionId, 'Execution ID', 100);
  const claimedExecutionId = stringValue(executionId);
  if (s.stopped) throw new Error('Desktop ended');
  if (kind !== 'desktop' || s.workerClaim)
    throw new Error('Desktop task is stale or already claimed');
  await this.authorizeWorkspaceStart(s);
  const drive = await assignedDrive(this.store, s.botId);
  if (drive && (projectDriveVersion !== 1 || (await this.store.bot(s.botId)).multiplayerExecution))
    throw new Error('This worker cannot start a sandbox with the assigned project drive');
  s.workerClaim = claimedExecutionId;
  s.projectDriveId = drive;
  s.workspaceClaimed = true;
  await this.store.saveDesktop(s);
  return { ok: true, ...(drive ? { projectDriveId: drive, projectDriveBotId: s.botId } : {}) };
}
export async function authorizeTask(
  this: Context,
  s: Session,
  taskId: string,
  epoch?: number | null,
): Promise<TaskRecord> {
  const task = await this.store.task(taskId);
  if (
    s.stopped ||
    s.mode !== 'agent' ||
    (epoch !== undefined && epoch !== s.epoch) ||
    s.activeTaskId !== taskId ||
    task.status !== 'running' ||
    task.sessionId !== s.id
  )
    throw new Error('Task no longer controls this desktop');
  return task;
}
export async function context(this: Context, s: Session) {
  if (!s.sandboxId && !s.stopped) await this.authorizeWorkspaceStart(s);
  return {
    ...s.public(),
    stopped: s.stopped,
    computerRequested: !!s.computerRequested,
    workspaceReady: !!s.workspaceReady,
    token: s.token,
    publicUrl: this.config.publicUrl,
    sandboxAllocation:
      s.stopped || (await this.store.bot(s.botId)).multiplayerExecution
        ? null
        : await this.credentials.allocation(s.botId),
  };
}
export async function authorizeWorkspaceStart(this: Context, s: Session): Promise<void> {
  await authorizeMultiplayerExecution(this.deps, await this.store.bot(s.botId));
  if (!s.createdForTaskId) return; // An explicit operator request is independent of agent permissions.
  const task = await this.authorizeRun(s.createdForTaskId, s.startAuthorization || {});
  if (s.startAuthorization?.purpose === 'agent') return;
  const enabled = effectiveToolPolicy(task, await this.store.bot(task.botId));
  if (
    !enabled.includes(
      s.startAuthorization
        ?.capability as import('../../shared/contracts/tool-capability.ts').CoreToolId,
    )
  )
    throw new Error('Bot Hub permission was revoked');
}
