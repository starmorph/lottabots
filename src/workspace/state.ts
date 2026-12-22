import { reconcileWorkspaceOnboarding } from '../onboarding/service.ts';
import { conversationArtifacts } from '../runtime/multiplayer-isolation.ts';
import { normalizeModelSelection } from '../../shared/contracts/model-settings.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import type { Lab } from '../lab.ts';
import type { Workspace, Task } from '../../shared/contracts/workspace.ts';
import { recoverySummary } from '../recovery/service.ts';
import { pendingActionFailure } from '../runtime/task-failure.ts';
import { webhookMessages } from './webhook-messages.ts';
type WorkspaceReader = Pick<
  Lab,
  'store' | 'config' | 'flushEvents' | 'checkTaskResume' | 'desktop'
>;
/** Bounded read model shared by the HTTP route and its browser contract. */
export async function workspaceState(context: WorkspaceReader): Promise<Workspace> {
  await context.flushEvents();
  await reconcileWorkspaceOnboarding(context.store, context.config.tenantScope);
  const bots = [];
  const defaultModel = (await context.store.modelSettings()).effective;
  for (const { bot, chats, events, skills } of await context.store.workspaceHistory()) {
    const publicBot = { ...bot };
    delete publicBot.onboarding;
    if (bot.deletingAt) {
      bots.push({
        ...publicBot,
        desktop: null,
        workspace: null,
        skills: [],
        chats: [],
        tasks: [],
        events: [],
      });
      continue;
    }
    const tasks = [];
    for (const task of await context.store.recentTasks(bot.id)) {
      if (!task.recovery) {
        tasks.push(taskView(task));
        continue;
      }
      const { resumeCandidate, decision, ...summary } = recoverySummary(task)!;
      const recovery = {
        ...summary,
        decision: { ...decision, canResume: false },
        canResume: false,
        reason: 'This task has no safe resumable checkpoint.',
      };
      if (resumeCandidate) {
        try {
          await context.checkTaskResume(task, task.recovery.revision);
          recovery.canResume = true;
          recovery.reason = 'Confirmed work can be continued.';
          recovery.decision = { state: 'resumable', canResume: true, reason: recovery.reason };
        } catch (error) {
          recovery.reason = error instanceof Error ? error.message : String(error);
          recovery.decision = { state: 'unavailable', canResume: false, reason: recovery.reason };
        }
      } else if (task.recovery.pending)
        recovery.reason =
          task.result && !task.result.startsWith('An operation outcome is uncertain.')
            ? task.result
            : task.recovery.pending.startsWith('model:')
              ? 'The model request stopped before a response could be confirmed. Completed work was kept; no further tools were run.'
              : (await pendingActionFailure(context.store, task))!;
      recovery.decision.reason = recovery.reason;
      tasks.push({ ...taskView(task), recovery });
    }
    const desktop = context.desktop(bot.id);
    const blockingTaskId = desktop?.blockingCommandTaskId;
    const blockedTaskId =
      blockingTaskId &&
      tasks.some((t) => t.status === 'queued') &&
      tasks.some(
        (t) => t.id === blockingTaskId && ['interrupted', 'failed', 'cancelled'].includes(t.status),
      )
        ? blockingTaskId
        : undefined;
    bots.push({
      ...publicBot,
      effectiveModel: normalizeModelSelection(bot.modelSelection ?? defaultModel),
      desktop: desktop?.computerRequested ? desktop.public() : null,
      workspace: desktop
        ? {
            id: desktop.id,
            status: desktop.status,
            ready: !!desktop.workspaceReady,
            stopped: desktop.stopped,
            ...(blockedTaskId ? { blockedByCommand: blockedTaskId } : {}),
          }
        : null,
      skills,
      chats: await webhookMessages(context.store, bot.id, chats),
      tasks,
      events,
    });
  }
  return {
    executionEnabled: context.config.executionEnabled !== false,
    agentPrewarmEnabled:
      context.config.executionEnabled !== false &&
      context.config.agentConfigured &&
      context.config.agentPrewarmEnabled === true,
    agentConfigured: context.config.executionEnabled !== false && context.config.agentConfigured,
    bots,
    artifacts: await conversationArtifacts(context.store),
  };
}

function taskView(task: TaskRecord): Task {
  const {
    id,
    prompt,
    replyTo,
    status,
    createdAt,
    artifactIds,
    parentId,
    finishedAt,
    startedAt,
    partialReply,
    modelConfiguration,
    sendNowAt,
  } = task;
  return {
    id,
    prompt,
    replyTo,
    status,
    createdAt,
    artifactIds,
    parentId,
    finishedAt,
    startedAt,
    partialReply,
    modelConfiguration,
    sendNowAt,
  };
}
