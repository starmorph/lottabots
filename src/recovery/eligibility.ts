import type { TaskRecord } from '../../shared/contracts/entities.ts';
import type { RecoveryDecision } from '../../shared/contracts/recovery.ts';

export function agentOnlyWorkspace(task: TaskRecord): boolean {
  return (
    task.agentWorkspace?.ready === true &&
    task.agentWorkspace.usedTools === false &&
    task.agentWorkspace.sessionId === task.sessionId &&
    !task.computerRequest
  );
}

/** Necessary conditions shared by the read projection and authoritative continuation command. */
export function continuationCandidate(task: TaskRecord): RecoveryDecision {
  const no = (state: RecoveryDecision['state'], reason: string): RecoveryDecision => ({
    state,
    canResume: false,
    reason,
  });
  if (task.restoreQuarantined || task.recovery?.status === 'quarantined')
    return no(
      'ineligible',
      'Restored task is quarantined. Send a new message after reviewing the restored Bot Hub.',
    );
  if (!['failed', 'interrupted'].includes(task.status))
    return no('not-interrupted', 'Task recovery request is stale or unavailable');
  const recovery = task.recovery;
  if (!recovery) return no('ineligible', 'Task recovery request is stale or unavailable');
  if (recovery.pending || recovery.status === 'blocked')
    return no(
      'blocked',
      'An operation outcome is uncertain. Inspect its effects and send a new task.',
    );
  if (recovery.version !== 1 || recovery.status !== 'active')
    return no('ineligible', 'Task recovery version is unavailable');
  if (
    (task.sessionId || task.workspaceRequest || task.computerRequest) &&
    !agentOnlyWorkspace(task)
  )
    return no('ineligible', 'Tasks that used a sandbox require a new task after inspection');
  if (task.parentId || task.routine)
    return no('ineligible', 'Scheduled tasks and handoffs require a new task');
  if (recovery.revision <= 0 || recovery.turn === undefined)
    return no('ineligible', 'No confirmed checkpoint exists');
  if (recovery.turn >= 40)
    return no('ineligible', 'The model turn budget is exhausted; send a new task');
  return {
    state: 'candidate',
    canResume: true,
    reason: 'Confirmed work requires current authorization checks before continuation.',
  };
}
