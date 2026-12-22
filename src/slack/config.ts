export type SlackConfig = {
  signingSecret: string;
  appId: string;
  teamId: string;
  botUserId: string;
  botToken: string;
  /** Sign in with Slack (OpenID Connect) for one-click account linking. Optional. */
  signIn?: { clientId: string; clientSecret: string };
};
function slackSignInConfig(env: Record<string, string | undefined>): SlackConfig['signIn'] {
  const clientId = env.SLACK_CLIENT_ID,
    clientSecret = env.SLACK_CLIENT_SECRET;
  if (!clientId && !clientSecret) return undefined;
  if (
    !clientId ||
    !/^\d{1,20}\.\d{1,20}$/.test(clientId) ||
    !clientSecret ||
    !/^[A-Za-z0-9]{16,128}$/.test(clientSecret)
  )
    throw new Error('Configure SLACK_CLIENT_ID and SLACK_CLIENT_SECRET together');
  return { clientId, clientSecret };
}
export function slackConfig(env: Record<string, string | undefined>): SlackConfig | undefined {
  const signingSecret = env.SLACK_SIGNING_SECRET,
    appId = env.SLACK_APP_ID,
    teamId = env.SLACK_TEAM_ID,
    botUserId = env.SLACK_BOT_USER_ID,
    botToken = env.SLACK_BOT_TOKEN;
  if (![signingSecret, appId, teamId, botUserId, botToken].some(Boolean)) return undefined;
  if (
    !signingSecret ||
    signingSecret.length < 16 ||
    !appId ||
    !/^A[A-Z0-9]+$/.test(appId) ||
    !teamId ||
    !/^T[A-Z0-9]+$/.test(teamId) ||
    !botUserId ||
    !/^[UW][A-Z0-9]+$/.test(botUserId) ||
    !botToken ||
    !/^xoxb-[A-Za-z0-9-]+$/.test(botToken)
  )
    throw new Error('Configure all five Slack installation settings together');
  const signIn = slackSignInConfig(env);
  return { signingSecret, appId, teamId, botUserId, botToken, ...(signIn ? { signIn } : {}) };
}
