const origin = new URL(process.argv[2] || '');
if (
  origin.protocol !== 'https:' ||
  origin.username ||
  origin.password ||
  origin.pathname !== '/' ||
  origin.search ||
  origin.hash
)
  throw new Error('Pass the public HTTPS origin, for example https://bots.example.com');
process.stdout.write(
  JSON.stringify(
    {
      display_information: {
        name: 'LottaBots',
        description: 'Talk to your bots in Slack channels and direct messages.',
        background_color: '#151718',
      },
      features: {
        bot_user: { display_name: 'lottabots', always_online: false },
        app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      },
      oauth_config: {
        // Sign in with Slack returns here. Must match SLACK_SIGN_IN_CALLBACK_PATH.
        redirect_urls: [`${origin.origin}/api/slack/oauth/callback`],
        scopes: {
          // Sign in with Slack only learns who the person is: no message or profile access.
          user: ['openid'],
          bot: [
            'app_mentions:read',
            'chat:write',
            'im:history',
            'channels:history',
            'groups:history',
            'users:read',
          ],
        },
      },
      settings: {
        event_subscriptions: {
          request_url: `${origin.origin}/workspaces/hooks/slack`,
          bot_events: ['app_mention', 'message.im', 'message.channels', 'message.groups'],
        },
        org_deploy_enabled: false,
        socket_mode_enabled: false,
      },
    },
    null,
    2,
  ) + '\n',
);
