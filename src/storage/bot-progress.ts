import { parseBotProgress, type BotProgress } from '../../shared/contracts/bot-progress.ts';
import type { Store } from '../store.ts';

/** Called inside the workspace's owned transaction after bot ownership checks.
 * Project in Postgres so frequent progress reads never transfer task inputs or results. */
export async function readBotProgress(
  store: Pick<Store, 'query'>,
  botId: string,
): Promise<BotProgress> {
  const rows = await store.query<{ progress: unknown }>(
    `SELECT jsonb_strip_nulls(jsonb_build_object(
       'id',id,'status',json->'status',
       'resumeCount',COALESCE(json->'recovery'->'resumeCount','0'::jsonb),
       'partialReply',CASE WHEN json->>'status'='running' THEN json->'partialReply' ELSE NULL END
     )) AS progress
     FROM (SELECT id,json,created_at,seq FROM tasks WHERE bot_id=$1
       ORDER BY created_at DESC,seq DESC LIMIT 20) recent ORDER BY created_at,seq`,
    [botId],
  );
  return parseBotProgress({ version: 1, botId, tasks: rows.map((row) => row.progress) });
}
