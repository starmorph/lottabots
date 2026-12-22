import type { WorkspaceConnection } from './contracts'

export function notionConnectionCopy(authProfile: string) {
  return authProfile === 'api-key'
    ? {
        name: 'Notion for team bots',
        description: 'Dedicated integration token · Only pages shared with the integration',
        action: 'Set up team access',
        help: 'For bots you manage for your team. Add a workspace-owned Notion integration token, then choose which bots can use it. Your account connection stays separate.',
      }
    : {
        name: 'Notion: your account',
        description: 'Sign in with Notion · Uses your account’s permissions',
        action: 'Connect account',
        help: 'Sign in with your Notion account, then choose which bots may use your access. This connection acts on your behalf.',
      }
}

export function connectionDisplayName(connection: WorkspaceConnection) {
  if (connection.pluginId === 'github' && ['GitHub App (repositories and coding)', 'GitHub: your account'].includes(connection.name)) return 'GitHub: your account'
  const defaults = ['Notion workspace', 'Personal account (OAuth)', 'Team integration (API token)', 'Notion for team bots', 'Notion: your account']
  return connection.pluginId === 'notion' && defaults.includes(connection.name)
    ? notionConnectionCopy(connection.authProfile).name
    : connection.name
}
