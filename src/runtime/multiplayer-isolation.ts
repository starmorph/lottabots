import type { BotRecord, TaskRecord } from '../../shared/contracts/entities.ts';
import { normalizeBotTarget } from '../../shared/contracts/bot-customization.ts';
import { multiplayerToolAllowed } from '../../shared/contracts/multiplayer-tools.ts';
import type { RuntimeDeps } from '../runtime-types.ts';
import type { Store } from '../store.ts';

export function assertMultiplayerTool(bot: BotRecord, name: string) {
  if (bot.multiplayerExecution && !multiplayerToolAllowed(name))
    throw new Error('This tool is unavailable in a shared bot conversation');
}

/** Recheck the current grant at every admission, continuation and worker effect. */
export async function authorizeMultiplayerExecution(
  deps: Pick<RuntimeDeps, 'authorizeMultiplayerExecution'>,
  bot: BotRecord,
  task?: TaskRecord,
) {
  if (!bot.multiplayerExecution) return;
  if (!deps.authorizeMultiplayerExecution)
    throw new Error('Shared bot execution authorization is unavailable');
  await deps.authorizeMultiplayerExecution(bot, task);
}

/** Explicitly shared inputs are immutable copies owned by the execution bot. */
export async function assertMultiplayerArtifacts(
  store: Pick<Store, 'artifact' | 'bot'>,
  bot: BotRecord,
  ids: readonly string[],
) {
  for (const id of ids) {
    const artifact = await store.artifact(id);
    if (artifact.botId === bot.id) continue;
    if (
      bot.multiplayerExecution ||
      (artifact.botId && (await store.bot(artifact.botId)).multiplayerExecution)
    )
      throw new Error('Artifact is unavailable in this conversation');
  }
}

export async function assertMultiplayerToolInput(
  store: Pick<Store, 'bot' | 'artifact'>,
  task: TaskRecord,
  name: string,
  args: Record<string, unknown>,
) {
  const bot = await store.bot(task.botId);
  assertMultiplayerTool(bot, name);
  const targets = [args.botId];
  for (const value of targets) {
    const target = normalizeBotTarget(value);
    if (
      target &&
      target !== task.botId &&
      (bot.multiplayerExecution || (await store.bot(target)).multiplayerExecution)
    )
      throw new Error('Other bots are unavailable in this conversation');
  }
  const references = [
    ...(name === 'read_artifact' ? [args.id] : []),
    ...(name === 'read_document' || name === 'import_file' ? [args.artifactId] : []),
    args.replacesArtifactId,
  ].filter((id): id is string => typeof id === 'string');
  await assertMultiplayerArtifacts(store, bot, references);
}

/** Personal shelves do not implicitly expose shared conversations to other bots. */
export async function conversationArtifacts(
  store: Pick<Store, 'artifacts' | 'query'>,
  botId?: string,
) {
  const bots = await store.query<{ id: string }>(
    "SELECT id FROM bots WHERE json->'multiplayerExecution' IS NOT NULL",
  );
  const internal = new Set(bots.map((bot) => bot.id));
  const artifacts = await store.artifacts();
  return internal.has(botId ?? '')
    ? artifacts.filter((artifact) => artifact.botId === botId)
    : artifacts.filter((artifact) => !artifact.botId || !internal.has(artifact.botId));
}
