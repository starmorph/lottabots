import { isRecord } from './validation.ts';

export type SlackPreferences = {
  version: number;
  enabled: boolean;
  bots: { botId: string; alias: string }[];
  defaultBotId: string | null;
  channels: { channelId: string; botId: string }[];
};
/** Why a Sign in with Slack attempt did not link. Shown to the user; never provider detail. */
export const SLACK_SIGN_IN_FAILURES = [
  'unavailable',
  'expired',
  'denied',
  'wrong_workspace',
  'already_linked',
  'in_use',
  'failed',
] as const;
export type SlackSignInFailure = (typeof SLACK_SIGN_IN_FAILURES)[number];
export function slackSignInFailure(value: unknown): SlackSignInFailure {
  return SLACK_SIGN_IN_FAILURES.find((reason) => reason === value) ?? 'failed';
}
export type SlackSettings = {
  configured: boolean;
  /** One-click Sign in with Slack is set up; otherwise linking uses a DM code. */
  signIn?: boolean;
  appId?: string;
  teamId?: string;
  botUserId?: string;
  linked: { userId: string; linkedAt: number } | null;
  preferences: SlackPreferences;
  bots: { id: string; name: string; sharedInstructions: string }[];
  deliveries: { id: string; status: string; createdAt: number }[];
};
export const defaultSlackPreferences = (): SlackPreferences => ({
  version: 0,
  enabled: false,
  bots: [],
  defaultBotId: null,
  channels: [],
});
export function slackPreferences(value: unknown): SlackPreferences {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.version) ||
    typeof value.version !== 'number' ||
    value.version < 0 ||
    typeof value.enabled !== 'boolean' ||
    !Array.isArray(value.bots) ||
    value.bots.length > 50 ||
    !Array.isArray(value.channels) ||
    value.channels.length > 50
  )
    throw new Error('Invalid Slack settings');
  const bots = value.bots.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.botId !== 'string' ||
      !/^[a-z0-9-]{1,100}$/.test(item.botId) ||
      typeof item.alias !== 'string' ||
      !/^[a-z][a-z0-9-]{0,39}$/.test(item.alias) ||
      ['link', 'bots', 'help'].includes(item.alias)
    )
      throw new Error('Choose a unique bot alias using lowercase letters, numbers and hyphens');
    return { botId: item.botId, alias: item.alias };
  });
  if (
    new Set(bots.map((b) => b.alias)).size !== bots.length ||
    new Set(bots.map((b) => b.botId)).size !== bots.length
  )
    throw new Error('Each Slack bot and alias must be unique');
  const ids = new Set(bots.map((b) => b.botId));
  if (
    value.defaultBotId !== null &&
    (typeof value.defaultBotId !== 'string' || !ids.has(value.defaultBotId))
  )
    throw new Error('Choose an enabled bot for DMs');
  const channels = value.channels.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.channelId !== 'string' ||
      !/^[CG][A-Z0-9]{1,63}$/.test(item.channelId) ||
      typeof item.botId !== 'string' ||
      !ids.has(item.botId)
    )
      throw new Error('Choose a channel ID and an enabled bot');
    return { channelId: item.channelId, botId: item.botId };
  });
  if (new Set(channels.map((c) => c.channelId)).size !== channels.length)
    throw new Error('Each channel needs one default bot');
  return {
    version: value.version,
    enabled: value.enabled,
    bots,
    defaultBotId: value.defaultBotId,
    channels,
  };
}

export function parseSlackSettings(value: unknown): SlackSettings {
  if (
    !isRecord(value) ||
    typeof value.configured !== 'boolean' ||
    !Array.isArray(value.bots) ||
    !Array.isArray(value.deliveries)
  )
    throw new Error('Invalid Slack settings response');
  let linked: SlackSettings['linked'] = null;
  if (value.linked !== null) {
    if (
      !isRecord(value.linked) ||
      typeof value.linked.userId !== 'string' ||
      typeof value.linked.linkedAt !== 'number'
    )
      throw new Error('Invalid Slack account');
    linked = { userId: value.linked.userId, linkedAt: value.linked.linkedAt };
  }
  const bots = value.bots.map((bot: unknown) => {
    if (
      !isRecord(bot) ||
      typeof bot.id !== 'string' ||
      typeof bot.name !== 'string' ||
      typeof bot.sharedInstructions !== 'string'
    )
      throw new Error('Invalid Slack bot');
    return { id: bot.id, name: bot.name, sharedInstructions: bot.sharedInstructions };
  });
  const deliveries = value.deliveries.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.status !== 'string' ||
      typeof item.createdAt !== 'number'
    )
      throw new Error('Invalid Slack delivery');
    return { id: item.id, status: item.status, createdAt: item.createdAt };
  });
  const publicIds: { appId?: string; teamId?: string; botUserId?: string } = {};
  for (const key of ['appId', 'teamId', 'botUserId'] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'string') throw new Error('Invalid Slack installation');
      publicIds[key] = value[key];
    }
  }
  return {
    configured: value.configured,
    ...(value.signIn === true ? { signIn: true } : {}),
    ...publicIds,
    linked,
    preferences: slackPreferences(value.preferences),
    bots,
    deliveries,
  };
}
