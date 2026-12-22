import {connectionDisplayName} from './connection-copy'
import { useState } from 'react'
import { UserRound } from 'lucide-react'
import { ChoiceGroup, ListRow } from '../../components/settings-list'
import { Notice, useAction } from './ConnectionControls'
import { appAccessGrant, appAccessState } from './app-access'
import type { AppAccessLevel } from './app-access'
import type { BotGrant, ConnectionBot, WorkspaceConnection } from './contracts'

export function BotAppAccess({ bot, connection, save }: {
  bot: ConnectionBot
  connection: WorkspaceConnection
  save: (grant: BotGrant) => Promise<void>
}) {
  const server = connection.grants.find(grant => grant.botId === bot.id) ?? appAccessGrant(bot.id, [], 'none')
  const incoming = JSON.stringify(server)
  const [saved, setSaved] = useState<{ baseline: string; grant: BotGrant } | null>(null)
  const grant = saved?.baseline === incoming ? saved.grant : server
  const level = appAccessState(grant, connection.tools)
  const action = useAction()
  const uncertain = action.error?.code === 'unconfirmed'
  const canEnable = connection.status === 'connected' && connection.tools.length > 0
  const hasWrites = connection.tools.some(tool => tool.effect === 'write')
  const hasReads = connection.tools.some(tool => tool.effect === 'read')

  async function change(next: AppAccessLevel) {
    const updated = appAccessGrant(bot.id, connection.tools, next)
    const success = await action.run('Saving', () => save(updated))
    if (success) setSaved({ baseline: incoming, grant: updated })
  }

  const options: { value: AppAccessLevel | 'custom'; label: string; disabled?: boolean }[] = [
    { value: 'none', label: 'None' },
    { value: 'read', label: 'Read', disabled: !canEnable || !hasReads },
    { value: 'write', label: 'Read & write', disabled: !canEnable || !hasWrites },
    ...(level === 'custom' ? [{ value: 'custom' as const, label: 'Custom', disabled: true }] : []),
  ]
  return <>
    <ListRow icon={UserRound} title={bot.name} meta={action.busy ? 'Saving…' : level === 'custom' ? 'Custom permissions kept from earlier settings' : level === 'write' ? 'Can read and make changes' : level === 'read' ? 'Can read, but cannot make changes' : 'No access'}>
      <ChoiceGroup label={`${connectionDisplayName(connection)} access for ${bot.name}`} value={level} options={options} disabled={!!action.busy || uncertain} onChange={value => {
        if (value === 'none' || value === 'read' || value === 'write') void change(value)
      }}/>
    </ListRow>
    {action.error && <Notice error>{uncertain ? 'Access could not be confirmed. Reload the page to check before changing it again.' : action.error.message}</Notice>}
  </>
}
