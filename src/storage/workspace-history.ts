import type { BotRecord, ChatRecord, EventRecord } from '../../shared/contracts/entities.ts';
import { bundledSkills, skillSummary, type Skill } from '../skills/catalog.ts';
import type { Store } from '../store.ts';

type History = {
  bot: BotRecord;
  chats: ChatRecord[];
  events: EventRecord[];
  skills: ReturnType<typeof skillSummary>[];
};

/** Read the sidebar and histories under the caller's workspace scope. Keep
 * recovery records out of the batch so only one bot's private checkpoints are
 * retained at a time. Never use a client-supplied list of bot IDs here. */
export async function workspaceHistory(store: Pick<Store, 'transaction' | 'bots' | 'query'>) {
  return store.transaction(async () => {
    const histories = new Map<string, History>();
    const ids: string[] = [];
    for (const bot of await store.bots({ includeDeleting: true })) {
      if (bot.multiplayerExecution) continue;
      histories.set(bot.id, { bot, chats: [], events: [], skills: [] });
      if (!bot.deletingAt) ids.push(bot.id);
    }
    if (!ids.length) return [...histories.values()];

    // Apply the 500-row window independently using the (bot_id, seq) index.
    const chats = await store.query<{ bot_id: string; json: ChatRecord }>(
      `SELECT recent.bot_id, recent.json FROM unnest($1::text[]) AS selected(id)
       CROSS JOIN LATERAL (
         SELECT bot_id, seq, json FROM chats WHERE bot_id=selected.id ORDER BY seq DESC LIMIT 500
       ) recent ORDER BY recent.bot_id, recent.seq`,
      [ids],
    );
    for (const row of chats) histories.get(row.bot_id)?.chats.push(row.json);
    const events = await store.query<{ bot_id: string; json: EventRecord }>(
      'SELECT bot_id,json FROM events WHERE bot_id=ANY($1::text[]) ORDER BY bot_id,seq',
      [ids],
    );
    for (const row of events) histories.get(row.bot_id)?.events.push(row.json);

    // Normal installs include descriptions. Only old rows need SKILL.md for
    // frontmatter. Never transfer an entire installed archive for a summary.
    const installed = await store.query<{ bot_id: string; json: Skill }>(
      `SELECT bot_id, (json - 'files') || jsonb_build_object('files',
         CASE WHEN json->>'description' IS NULL
           THEN jsonb_build_object('SKILL.md', json->'files'->'SKILL.md')
           ELSE '{}'::jsonb END) AS json
       FROM bot_skills WHERE bot_id=ANY($1::text[]) ORDER BY bot_id,name`,
      [ids],
    );
    for (const id of ids) histories.get(id)?.skills.push(...bundledSkills.map(skillSummary));
    for (const row of installed) histories.get(row.bot_id)?.skills.push(skillSummary(row.json));
    return [...histories.values()];
  });
}
