import { qualifiedSelection } from '../providers/catalog.ts';
import { createHash, randomUUID } from 'node:crypto';
import { defaultAvatar } from '../../shared/contracts/avatar.ts';
import { normalizeBotProfile } from '../../shared/contracts/bot-profile.ts';
import { BOT_TEMPLATES } from '../../shared/contracts/bot-templates.ts';
import { insertOnboardingWelcome } from './starter-welcome.ts';
import { sameSidebarGroup, sortSidebarBots } from '../../shared/contracts/bot-sidebar.ts';
import type { BotRecord, Sidebar } from '../../shared/contracts/entities.ts';
import {
  LEGACY_CORE_TOOLS,
  normalizeEnabledTools,
  snapshotToolPolicy,
} from '../../shared/contracts/tool-capability.ts';
import { isRecord, record } from '../../shared/contracts/validation.ts';
import { updateReadPosition } from '../chat-read-state.ts';
import type { Store } from '../store.ts';
import { text } from '../store.ts';
type Context = Pick<
  Store,
  'query' | 'transaction' | 'bot' | 'saveBot' | 'bots' | 'chat' | 'modelCatalog'
>;
export async function bots(this: Context, { includeDeleting = false } = {}): Promise<BotRecord[]> {
  return (
    await this.query<{ json: import('../../shared/contracts/entities.ts').BotRecord }>(
      `SELECT json FROM bots WHERE json->>'deletedAt' IS NULL ${includeDeleting ? '' : "AND json->>'deletingAt' IS NULL"} ORDER BY seq`,
    )
  ).map((r) => r.json);
}
export async function bot(
  this: Context,
  id: string,
  { includeDeleting = false } = {},
): Promise<BotRecord> {
  const [r] = await this.query<{ json: import('../../shared/contracts/entities.ts').BotRecord }>(
    "SELECT json FROM bots WHERE id=$1 AND json->>'deletedAt' IS NULL",
    [id],
  );
  if (!r) throw new Error('Bot not found');
  if (r.json.deletingAt && !includeDeleting)
    throw new Error('Bot is being deleted. Finish cleanup before continuing.');
  return r.json;
}
export async function updateBotSidebar(this: Context, id: string, input: unknown) {
  if (
    !isRecord(input) ||
    !Object.keys(input).length ||
    Object.keys(input).some(
      (key) =>
        !['pinned', 'hidden', 'unread', 'section', 'name', 'readThroughId', 'beforeId'].includes(
          key,
        ),
    )
  )
    throw new Error('Invalid sidebar settings');
  if (input.readThroughId !== undefined) {
    text(input.readThroughId, 'Message ID', 120);
    if (Object.keys(input).length !== 1)
      throw new Error('Read position must be updated separately');
  }
  const patch: Sidebar = {};
  for (const key of ['pinned', 'hidden', 'unread'] as const)
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'boolean') throw new Error(`${key} must be a boolean`);
      patch[key] = input[key];
    }
  if (input.section !== undefined) {
    if (
      typeof input.section !== 'string' ||
      input.section.length > 40 ||
      input.section.includes('\0')
    )
      throw new Error('Section must contain at most 40 characters');
    patch.section = input.section.trim();
  }
  const name = input.name === undefined ? undefined : text(input.name, 'Name', 40);
  const moving = Object.hasOwn(input, 'beforeId');
  if (moving) {
    if (typeof input.pinned !== 'boolean' || typeof input.section !== 'string')
      throw new Error('A sidebar move requires a destination group');
    if (input.beforeId !== null) text(input.beforeId, 'Destination bot ID', 120);
  }
  return this.transaction(async () => {
    const bot = await this.bot(id);
    const sidebar = { ...(await updateReadPosition(this, bot, input)), ...patch };
    if (!sameSidebarGroup(bot.sidebar ?? {}, sidebar)) delete sidebar.order;
    if (moving) {
      if (bot.deletingAt || sidebar.hidden) throw new Error('Only visible bots can be reordered');
      const peers = sortSidebarBots(
        (await this.bots()).filter(
          (peer) =>
            peer.id !== id &&
            !peer.sidebar?.hidden &&
            !peer.deletingAt &&
            sameSidebarGroup(peer.sidebar ?? {}, sidebar),
        ),
      );
      const index =
        input.beforeId === null
          ? peers.length
          : peers.findIndex((peer) => peer.id === input.beforeId);
      if (index < 0) throw new Error('Destination bot is not in this sidebar group');
      peers.splice(index, 0, { ...bot, sidebar });
      for (const [order, peer] of peers.entries()) {
        if (peer.id === id) sidebar.order = order;
        else await this.saveBot({ ...peer, sidebar: { ...peer.sidebar, order } });
      }
    }
    return this.saveBot({
      ...bot,
      ...(name === undefined ? {} : { name }),
      sidebar,
    });
  });
}
export async function migrateToolPolicies(this: Context): Promise<void> {
  return this.transaction(async () => {
    for (const bot of await this.bots())
      if (bot.toolPolicyVersion === undefined)
        await this.saveBot({
          ...bot,
          toolPolicyVersion: 1,
          toolPolicyRevision: 1,
          enabledTools: normalizeEnabledTools(bot.enabledTools ?? LEGACY_CORE_TOOLS),
          toolPolicyMigratedAt: Date.now(),
        });
  });
}
export async function updateBotProfile(this: Context, id: string, value: unknown) {
  const input = record(value);
  const profile = normalizeBotProfile(input);
  return this.transaction(async () => {
    const bot = await this.bot(id);
    if (
      profile.modelSelection &&
      (profile.modelSelection.provider !== bot.modelSelection?.provider ||
        profile.modelSelection.model !== bot.modelSelection?.model ||
        profile.modelSelection.intensity !== bot.modelSelection?.intensity)
    )
      qualifiedSelection(profile.modelSelection, this.modelCatalog);
    snapshotToolPolicy(bot);
    const changed =
      profile.enabledTools !== undefined &&
      JSON.stringify(profile.enabledTools) !== JSON.stringify(bot.enabledTools);
    if (
      (changed || input.expectedToolPolicyRevision !== undefined) &&
      input.expectedToolPolicyRevision !== bot.toolPolicyRevision
    )
      throw Object.assign(new Error('Tool settings changed. Refresh before saving.'), {
        code: 'tool_policy_conflict',
      });
    return this.saveBot({
      ...bot,
      ...profile,
      toolPolicyRevision: bot.toolPolicyRevision + (changed ? 1 : 0),
    });
  });
}
export async function createBot(
  this: Context,
  value: unknown,
  requestId: string,
): Promise<BotRecord> {
  return this.transaction(async () => {
    text(requestId, 'Request ID', 100);
    const input = record(value);
    const profile = normalizeBotProfile(input);
    const templateId = input.templateId;
    if (
      templateId !== undefined &&
      (typeof templateId !== 'string' ||
        !BOT_TEMPLATES.some((template) => template.id === templateId))
    )
      throw new Error('Choose an available bot template');
    const color =
      typeof input.color === 'string' && ['green', 'orange', 'blue'].includes(input.color)
        ? input.color
        : 'green';
    const creationInputHash = createHash('sha256')
      .update(
        JSON.stringify({ ...profile, color, ...(templateId === undefined ? {} : { templateId }) }),
      )
      .digest('hex');
    const [previous] = await this.query<{
      json: import('../../shared/contracts/entities.ts').BotRecord;
    }>("SELECT json FROM bots WHERE json->>'creationRequestId'=$1", [requestId]);
    if (previous) {
      if (previous.json.deletedAt || previous.json.deletingAt)
        throw new Error('This bot was deleted');
      if (previous.json.creationInputHash && previous.json.creationInputHash !== creationInputHash)
        throw new Error('Request ID was already used for a different bot profile');
      return previous.json;
    }
    if (profile.modelSelection) qualifiedSelection(profile.modelSelection, this.modelCatalog);
    if ((await this.bots()).filter((bot) => !bot.multiplayerExecution).length >= 24)
      throw new Error('This Bot Hub supports up to 24 bots');
    const id = `bot-${randomUUID()}`;
    const bot: BotRecord = {
      id,
      ...profile,
      enabledTools: profile.enabledTools ?? [],
      toolPolicyVersion: 1,
      toolPolicyRevision: 1,
      avatar: profile.avatar ?? defaultAvatar(id),
      role: '',
      color,
      profileVersion: 1,
      paused: false,
      createdAt: Date.now(),
      ...(typeof templateId === 'string' ? { templateId } : {}),
      ...(templateId === 'onboarding'
        ? {
            onboarding: { version: 1 as const, startedAt: Date.now(), explored: {}, completed: {} },
          }
        : {}),
      creationRequestId: requestId,
      creationInputHash,
    };
    await this.query('INSERT INTO bots(id,json) VALUES ($1,$2)', [bot.id, bot]);
    await this.chat(bot.id, 'system', `${bot.name} is ready. Send a message to get started.`);
    if (templateId === 'onboarding') await insertOnboardingWelcome(this, bot.id);
    return bot;
  });
}
