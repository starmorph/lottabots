import type { TaskRecord } from '../../shared/contracts/entities.ts';
import {
  commandOutputPage,
  parseCommandOutputRequest,
} from '../../shared/contracts/command-output.ts';
import type { Lab } from '../lab.ts';
import { saved } from './skill-results.ts';

type Context = Pick<Lab, 'store' | 'config' | 'deps'>;

/** Invoked under the current worker's authorization and transaction, never in a guest. */
export async function readCommandOutput(this: Context, currentTask: TaskRecord, value: unknown) {
  const request = parseCommandOutputRequest(value);
  const source = await this.store.task(request.taskId);
  if (source.botId !== currentTask.botId) throw new Error('Command output belongs to another bot');
  if (
    (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
      (key) => source.authorization?.[key] !== currentTask.authorization?.[key],
    )
  )
    throw new Error('Command output authorization changed');
  const { row } = await saved.call(this, request.taskId, request.resultId, false);
  return {
    taskId: request.taskId,
    resultId: row.id,
    digest: row.digest,
    ...commandOutputPage(row.result[request.stream] ?? '', request, row.result.outputCapture),
  };
}

/** Discover references independently of short chat previews; contents remain behind the reader. */
export async function recentCommandResults(this: Pick<Context, 'store'>, task: TaskRecord) {
  return this.store.query<{ taskId: string; resultId: string; digest: string; callId: string }>(
    `SELECT o.task_id AS "taskId",o.id AS "resultId",o.digest,o.identity->>'callId' AS "callId"
       FROM result_outbox o JOIN tasks t ON t.id=o.task_id
       WHERE t.bot_id=$1 AND o.digest IS NOT NULL
         AND COALESCE((t.json->>'deletedAt')::bigint,0)=0
         AND COALESCE((t.json->>'restoreQuarantined')::boolean,false)=false
         AND COALESCE(t.json->'recovery'->>'status','')<>'quarantined'
         AND COALESCE(t.json->'authorization','null'::jsonb)=$2::jsonb
       ORDER BY o.ready_at DESC,o.id DESC LIMIT 20`,
    [task.botId, JSON.stringify(task.authorization ?? null)],
  );
}
