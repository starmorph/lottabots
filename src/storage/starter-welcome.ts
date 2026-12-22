import type { ChatRecord } from '../../shared/contracts/entities.ts';
import { ONBOARDING_WELCOME_MESSAGE } from '../../shared/contracts/bot-templates.ts';

export const onboardingWelcomeId = (botId: string): string => `welcome:${botId}:onboarding:v1`;

/** Call in the bot-creation transaction. This is saved UI content, not a model
 * reply: no task, sandbox, unread mutation, or reply notification is created.
 * Existing conversations are intentionally not backfilled.
 */
export async function insertOnboardingWelcome(
  database: { query(sql: string, values: unknown[]): Promise<unknown> },
  botId: string,
): Promise<void> {
  const message: ChatRecord = {
    id: onboardingWelcomeId(botId),
    kind: 'assistant',
    content: ONBOARDING_WELCOME_MESSAGE,
    time: Date.now(),
  };
  await database.query(
    `INSERT INTO chats(id,bot_id,json)
     SELECT $1,$2,$3 WHERE NOT EXISTS (
       SELECT 1 FROM chats WHERE bot_id=$2 AND json->>'kind' IN ('user','assistant','handoff-result')
     ) ON CONFLICT(id) DO NOTHING`,
    [message.id, botId, message],
  );
}
