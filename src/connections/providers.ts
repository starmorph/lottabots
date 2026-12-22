import type { ConnectionDefinition, OAuthProvider, ProviderStatus } from './types.ts';
import { NOTION_DEFINITION, NOTION_ENDPOINT } from './notion-tools.ts';
// Server-only registered-client configuration. This file never loads .env,
// writes credentials, registers applications, or makes provider requests.
// Verified against primary documentation and public authorization metadata on
// 2026-11-10. "available" means configured to attempt browser consent; it does
// not claim that a workspace, preview enrollment, or app approval was verified.
// https://linear.app/docs/mcp
// https://developers.notion.com/guides/mcp/build-mcp-client
// https://developers.google.com/workspace/guides/configure-mcp-servers
// https://accounts.google.com/.well-known/openid-configuration
// https://docs.slack.dev/ai/slack-mcp-server/
// https://mcp.slack.com/.well-known/oauth-authorization-server
// https://docs.slack.dev/reference/methods/oauth.v2.user.access/
// https://github.com/github/github-mcp-server/blob/main/docs/host-integration.md
// https://github.com/github/github-mcp-server/blob/main/docs/server-configuration.md
// https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
// https://developers.figma.com/docs/figma-mcp-server/
// Sanity metadata checked 2026-11-16: https://www.sanity.io/docs/ai/mcp-server

const googleScope = (name: string) => `https://www.googleapis.com/auth/${name}`;
/** App registrations belong to the web backend, not its child tool processes. */
export function withoutConnectorCredentials(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !key.startsWith('CONNECTOR_') && !key.startsWith('GITHUB_APP_'),
    ),
  );
}
const definition = (
  id: string,
  name: string,
  endpoint: string,
  scopes: string[] = [],
): ConnectionDefinition => ({
  id,
  name,
  transport: 'mcp',
  endpoint,
  authProfiles: ['oauth'],
  scopes,
});
const plugin = (
  id: string,
  name: string,
  description: string,
  connections: ConnectionDefinition[],
) => ({ id, name, version: '1.0.0', description, connections });
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

/** Public, manifest-ready data only. Client configuration never enters this catalog. */
export const OFFICIAL_CONNECTORS = freeze([
  plugin(
    'render',
    'Render',
    'Inspect and manage Render resources through its official MCP server. Choose tools for each bot; writes require explicit grants and every resource call names its Render workspace.',
    [
      {
        ...definition('render-api-key', 'Render API key', 'https://mcp.render.com/mcp'),
        authProfiles: ['api-key'],
      },
      definition('render', 'Render OAuth', 'https://mcp.render.com/mcp'),
    ],
  ),
  plugin(
    'linear',
    'Linear',
    'Read Linear issues, projects and comments through its official read-only MCP endpoint.',
    [definition('linear', 'Linear (read-only)', 'https://mcp.linear.app/mcp/readonly', ['read'])],
  ),
  plugin(
    'notion',
    'Notion',
    'Connect a team integration with its own page permissions, or sign in with your personal Notion account. Choose tools for each bot.',
    [
      {
        id: NOTION_DEFINITION,
        name: 'Notion for team bots',
        transport: 'api',
        adapter: NOTION_DEFINITION,
        endpoint: NOTION_ENDPOINT,
        authProfiles: ['api-key'],
        scopes: [],
      },
      definition('notion', 'Notion: your account', 'https://mcp.notion.com/mcp'),
    ],
  ),
  plugin(
    'google-workspace',
    'Google Workspace',
    'Read Gmail, Drive, Docs, Sheets and Calendar through Google’s official Developer Preview MCP servers.',
    [
      definition('gmail', 'Gmail', 'https://gmailmcp.googleapis.com/mcp/v1', [
        googleScope('gmail.readonly'),
      ]),
      definition('drive', 'Google Drive', 'https://drivemcp.googleapis.com/mcp/v1', [
        googleScope('drive.readonly'),
      ]),
      definition('docs', 'Google Docs', 'https://docsmcp.googleapis.com/mcp/v1', [
        googleScope('drive.readonly'),
        googleScope('documents.readonly'),
      ]),
      definition('sheets', 'Google Sheets', 'https://sheetsmcp.googleapis.com/mcp/v1', [
        googleScope('drive.readonly'),
        googleScope('spreadsheets.readonly'),
      ]),
      definition('calendar', 'Google Calendar', 'https://calendarmcp.googleapis.com/mcp/v1', [
        googleScope('calendar.calendarlist.readonly'),
        googleScope('calendar.events.freebusy'),
        googleScope('calendar.events.readonly'),
      ]),
    ],
  ),
  plugin(
    'slack',
    'Slack',
    'Search and read public and private channels with an approved internal or Marketplace Slack app. No messaging permissions are requested.',
    [
      definition('slack', 'Slack workspace', 'https://mcp.slack.com/mcp', [
        'search:read.public',
        'search:read.private',
        'channels:history',
        'groups:history',
        'channels:read',
        'groups:read',
        'users:read',
      ]),
    ],
  ),
  plugin(
    'github',
    'GitHub',
    'Use the GitHub App for repository-scoped Git, issues, pull requests, releases and Actions through GitHub’s official MCP. Writes require explicit bot grants.',
    [
      {
        id: 'github-app',
        name: 'GitHub: your account',
        transport: 'api',
        adapter: 'github-app',
        endpoint: 'https://api.github.com/',
        authProfiles: ['oauth'],
        scopes: [],
      },
      definition('github', 'GitHub (read-only)', 'https://api.githubcopilot.com/mcp/readonly', [
        'read:user',
        'read:org',
      ]),
      definition(
        'github-coding',
        'GitHub (code and pull requests)',
        'https://api.githubcopilot.com/mcp/',
        ['read:user', 'read:org', 'public_repo'],
      ),
    ],
  ),
  plugin(
    'figma',
    'Figma',
    'Read Figma designs and screenshots, then choose which bots may use discovered tools, including tools that change files.',
    [
      definition('figma', 'Figma', 'https://mcp.figma.com/mcp', ['mcp:connect']),
      definition('figma-codex', 'Figma through Codex', 'https://mcp.figma.com/mcp', [
        'mcp:connect',
      ]),
    ],
  ),
  plugin(
    'sanity',
    'Sanity',
    'Query content and explore schemas through Sanity’s official MCP server, then choose each bot’s tools. Writes require explicit bot grants.',
    [definition('sanity', 'Sanity workspace', 'https://mcp.sanity.io/', ['global'])],
  ),
]);

const catalog = new Map(OFFICIAL_CONNECTORS.map((p) => [p.id, p]));
const credentials = (env: NodeJS.ProcessEnv, prefix: string) => {
  const clientId = env[`${prefix}_CLIENT_ID`],
    clientSecret = env[`${prefix}_CLIENT_SECRET`];
  // Match OAuthBroker's registered profile limits before reporting availability.
  const validId =
    typeof clientId === 'string' &&
    clientId.length > 0 &&
    clientId.length <= 2048 &&
    // oxlint-disable-next-line no-control-regex -- Credential and authorization values must reject control bytes.
    !/[\x00-\x20\x7f]/.test(clientId);
  const validSecret =
    typeof clientSecret === 'string' &&
    clientSecret.length > 0 &&
    clientSecret.length <= 4096 &&
    clientSecret.trim().length > 0 &&
    !/[\r\n\0]/.test(clientSecret);
  return validId && validSecret ? { clientId, clientSecret } : null;
};
const publicStatus = (
  availability: string,
  statusMessage: string,
  oauth?: OAuthProvider,
): ProviderStatus => {
  const result = { availability, statusMessage };
  // Defense against accidental spreads/JSON responses. Callers must explicitly
  // read .oauth inside the trusted backend; public DTOs contain only status.
  if (oauth) Object.defineProperty(result, 'oauth', { value: freeze(oauth), enumerable: false });
  return Object.freeze(result);
};
const configured = (
  definition: ConnectionDefinition,
  auth: Pick<OAuthProvider, 'issuer' | 'authorizationEndpoint' | 'tokenEndpoint'>,
  credentials: { clientId: string; clientSecret: string },
  extra: Partial<OAuthProvider> = {},
): OAuthProvider => ({
  resource: definition.endpoint!,
  ...auth,
  ...credentials,
  tokenEndpointAuthMethod: 'client_secret_post',
  scopes: [...definition.scopes],
  includeResource: false,
  ...extra,
});

/**
 * Resolve a known provider's fixed endpoint/auth compatibility and server-side
 * app registration. Access, refresh and ID tokens are never accepted here.
 * oauth is deliberately non-enumerable and must not be persisted or exposed.
 */
export function connectorProvider(
  pluginId: string,
  definitionId: string,
  { env = process.env } = {},
) {
  const manifest = catalog.get(pluginId);
  if (!manifest)
    return publicStatus('available', 'Uses the trusted server’s advertised OAuth capabilities.');
  const d = manifest.connections.find((item) => item.id === definitionId);
  if (!d)
    return publicStatus('setup_required', 'This provider connection definition is not supported.');
  if (pluginId === 'render') {
    if (definitionId === 'render-api-key')
      return publicStatus(
        'available',
        'Connect with your Render API key for this sign-in session, then choose bot access.',
      );
    // Live metadata checked 2026-11-16: PKCE public clients, no DCR or CIMD.
    // Register this app's exact HTTPS callback; never borrow another client's ID.
    const clientId = env.CONNECTOR_RENDER_CLIENT_ID;
    if (
      !clientId ||
      clientId.length > 2048 ||
      /\s/.test(clientId) ||
      // oxlint-disable-next-line no-control-regex -- OAuth identifiers must reject control bytes.
      /[\u0000-\u001f\u007f]/u.test(clientId)
    )
      return publicStatus(
        'setup_required',
        'Register a Render public OAuth client with this app’s exact /api/connections/callback URL and configure CONNECTOR_RENDER_CLIENT_ID. No client secret is required.',
      );
    return publicStatus(
      'available',
      'Ready for Render browser consent. Select tools for each bot after connecting.',
      {
        resource: d.endpoint!,
        issuer: 'https://api.render.com',
        clientId,
        authorizationEndpoint: 'https://api.render.com/v1/oauth/authorize',
        tokenEndpoint: 'https://api.render.com/v1/oauth/token',
        tokenEndpointAuthMethod: 'none',
        scopes: [],
        includeResource: true,
      },
    );
  }
  if (pluginId === 'notion' && definitionId === NOTION_DEFINITION)
    return publicStatus(
      'available',
      'Use a workspace-owned integration token with explicitly shared pages. Saved encrypted for continued bot access.',
    );
  if (pluginId === 'linear' || pluginId === 'notion' || pluginId === 'sanity')
    return publicStatus(
      'available',
      'Ready for browser authorization. No preconfigured OAuth app is required; connection compatibility is checked during setup.',
    );
  if (pluginId === 'google-workspace') {
    const client = credentials(env, 'CONNECTOR_GOOGLE');
    if (env.CONNECTOR_GOOGLE_PREVIEW_ENABLED !== 'true' || !client)
      return publicStatus(
        'setup_required',
        'Configure the Google OAuth client and confirm Developer Preview access. Enable the product and MCP APIs, select “Use this client for an AI-powered agent”, and register this app’s exact callback URL.',
      );
    return publicStatus(
      'available',
      'Google preview configuration is present. Browser consent and provider checks still verify account access.',
      configured(
        d,
        {
          issuer: 'https://accounts.google.com',
          authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
          tokenEndpoint: 'https://oauth2.googleapis.com/token',
        },
        client,
      ),
    );
  }
  if (pluginId === 'slack') {
    const client = credentials(env, 'CONNECTOR_SLACK');
    if (!client)
      return publicStatus(
        'setup_required',
        'Configure a registered Slack app’s client ID and secret with the exact callback URL and PKCE enabled. Only internal or Marketplace apps can use Slack MCP.',
      );
    // Slack's MCP-specific metadata advertises client_secret_post and S256.
    // Its generic desktop PKCE guide uses oauth.v2.access instead; do not mix
    // that endpoint's public-client flow with this user-only MCP profile.
    return publicStatus(
      'available',
      'Slack app configuration is present. The app must be internal or Marketplace-approved with PKCE enabled.',
      configured(
        d,
        {
          issuer: 'https://mcp.slack.com',
          authorizationEndpoint: 'https://slack.com/oauth/v2_user/authorize',
          tokenEndpoint: 'https://slack.com/api/oauth.v2.user.access',
        },
        client,
        {
          authorizationScopeParameter: 'scope',
          authorizationScopeSeparator: ',',
          tokenScopeSeparator: ',',
          tokenResponseProfile: 'slack-user',
          allowMissingExpiry: true,
        },
      ),
    );
  }
  if (pluginId === 'github') {
    if (definitionId === 'github-app') {
      const client = credentials(env, 'GITHUB_APP');
      if (!client || !/^[a-z0-9-]+$/.test(env.GITHUB_APP_SLUG || ''))
        return publicStatus(
          'setup_required',
          'An administrator must configure GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET and GITHUB_APP_SLUG.',
        );
      return publicStatus(
        'available',
        'Connect your GitHub account, install the App on selected repositories, then grant each bot access.',
        configured(
          d,
          {
            issuer: 'https://github.com/login/oauth',
            authorizationEndpoint: 'https://github.com/login/oauth/authorize',
            tokenEndpoint: 'https://github.com/login/oauth/access_token',
          },
          client,
          { scopes: [], tokenScopeSeparator: ',', allowMissingExpiry: true },
        ),
      );
    }
    const client = credentials(env, 'CONNECTOR_GITHUB');
    if (!client)
      return publicStatus(
        'setup_required',
        'Configure a registered GitHub OAuth app’s client ID and secret with this app’s exact callback URL. Organization approval may also be required.',
      );
    const privateRepos = env.CONNECTOR_GITHUB_PRIVATE_REPOS === 'true';
    const coding = definitionId === 'github-coding';
    return publicStatus(
      'available',
      coding
        ? `GitHub coding access for ${privateRepos ? 'public and private' : 'public'} repositories. Choose tools for each bot and explicitly allow writes to create branches, commits or pull requests. Sandbox git authentication is configured separately.`
        : privateRepos
          ? 'Private repository access is enabled. GitHub’s repo OAuth scope permits writes outside MCP; this connection uses the read-only MCP endpoint and bot grants.'
          : 'Ready for GitHub browser consent. Default scopes cover identity, organizations and public repositories; private repositories are not enabled.',
      configured(
        d,
        {
          issuer: 'https://github.com/login/oauth',
          authorizationEndpoint: 'https://github.com/login/oauth/authorize',
          tokenEndpoint: 'https://github.com/login/oauth/access_token',
        },
        client,
        {
          scopes: [...d.scopes, ...(privateRepos ? ['repo'] : [])],
          allowMissingExpiry: true,
          tokenScopeSeparator: ',',
        },
      ),
    );
  }
  if (pluginId === 'figma') {
    const client = credentials(env, 'CONNECTOR_FIGMA');
    if (env.CONNECTOR_FIGMA_CLIENT_APPROVED !== 'true')
      return publicStatus(
        'setup_required',
        'Figma client approval has not been confirmed. Your administrator must obtain approval for LottaBots, register its callback URL, and configure the approved client before you can sign in.',
      );
    if (!client)
      return publicStatus(
        'setup_required',
        'Figma client approval is marked complete, but its client ID or secret is missing or invalid. Ask your administrator to finish the server configuration, then refresh Connections.',
      );
    return publicStatus(
      'available',
      'Approved Figma client configuration is present. Figma still verifies approval and account permissions during browser consent.',
      configured(
        d,
        {
          issuer: 'https://api.figma.com',
          authorizationEndpoint: 'https://www.figma.com/oauth/mcp',
          tokenEndpoint: 'https://api.figma.com/v1/oauth/token',
          // Figma exposes a native MCP authorization server. Bind both authorization
          // and token requests to its advertised MCP resource per RFC 8707.
        },
        client,
        { includeResource: true },
      ),
    );
  }
  return publicStatus('setup_required', 'Provider configuration is unavailable.');
}
