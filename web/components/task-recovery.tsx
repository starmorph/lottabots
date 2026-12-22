import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Bot } from '../lib/api';
import { usePrivateApi } from './private-session';
import { LoadingLabel } from './loading';

export function TaskRecovery({ bot, enabled }: { bot: Bot; enabled: boolean }) {
  const api = usePrivateApi(),
    client = useQueryClient(),
    task = bot.tasks.at(-1);
  const resume = useMutation({
    mutationFn: ({ id, revision }: { id: string; revision: number }) =>
      api(`/api/tasks/${id}/resume`, { revision }),
    onSettled: () => client.invalidateQueries({ queryKey: ['workspace'] }),
  });
  const replace = useMutation({
    mutationFn: ({ sessionId, taskId }: { sessionId: string; taskId: string }) =>
      api(`/api/bots/${bot.id}/recover-sandbox`, { sessionId, taskId }),
    retry: false,
    onSettled: () => client.invalidateQueries({ queryKey: ['workspace'] }),
  });
  const workspace = bot.workspace;
  if (workspace?.blockedByCommand) {
    const taskId = workspace.blockedByCommand;
    return (
      <section className="task-recovery" aria-label="Sandbox recovery">
        <p>
          The previous command has no confirmed result. Replacing this sandbox discards its
          temporary files. Shared drive files and queued messages are kept.
        </p>
        <button
          type="button"
          className="button"
          disabled={!enabled || replace.isPending}
          onClick={() => replace.mutate({ sessionId: workspace.id, taskId })}
        >
          {replace.isPending ? 'Stopping sandbox…' : 'Replace sandbox'}
        </button>
        {replace.error && (
          <p role="alert">Replacement could not be confirmed. Check the sandbox status.</p>
        )}
      </section>
    );
  }
  if (!task?.recovery || !['failed', 'interrupted'].includes(task.status)) return null;
  const recovery = task.recovery,
    blocked = recovery.pending || recovery.status === 'blocked',
    canResume =
      enabled &&
      recovery.canResume &&
      !bot.tasks.some((t) => ['queued', 'running', 'dispatching'].includes(t.status));
  return (
    <section className="task-recovery" aria-label="Interrupted work">
      {blocked ? (
        <details>
          <summary>Failure details</summary>
          <p>{recovery.reason}</p>
          <p>
            Task reference: <code>{task.id}</code>
          </p>
        </details>
      ) : (
        <p>
          {recovery.canResume
            ? 'This task stopped. You can continue from its confirmed saved work.'
            : recovery.reason}
        </p>
      )}
      {canResume && (
        <button
          type="button"
          className="button"
          disabled={resume.isPending}
          onClick={() => resume.mutate({ id: task.id, revision: recovery.revision })}
        >
          {resume.isPending ? <LoadingLabel>Continuing…</LoadingLabel> : 'Continue saved work'}
        </button>
      )}
      {resume.error && (
        <p role="alert">
          Continuation could not be confirmed. Check the task’s status before trying again.
        </p>
      )}
    </section>
  );
}
