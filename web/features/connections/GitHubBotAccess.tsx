import {useState} from 'react'
import {Link,Settings2} from 'lucide-react'
import type {GitHubAccessPolicy,GitHubRepository} from '../../../shared/contracts/github'
import type {ConnectionBot,ConnectionsActions,WorkspaceConnection} from './contracts'
import {Button,Notice,useAction} from './ConnectionControls'
import {GitHubAccessForm,accessLabel} from './GitHubAccessForm'

export function GitHubBotAccess({bot,connection,repositories,actions}:{bot:ConnectionBot;connection:WorkspaceConnection;repositories:GitHubRepository[];actions:ConnectionsActions}) {
  const [editing,setEditing]=useState(false),action=useAction()
  const grant=connection.grants.find(g=>g.botId===bot.id)
  const inherited=grant?.githubAccessSource==='shared'
  const policy:GitHubAccessPolicy={tools:grant?.tools??[],allowWrites:grant?.allowWrites??false,repositoryIds:grant?.repositoryIds??[],gitAccess:grant?.gitAccess??'none'}
  const shared=connection.githubSharedAccess
  const inherit=async()=>{if(shared)await actions.saveGithubAccess(connection.id,{...shared,kind:'shared',botIds:[...new Set([...connection.grants.filter(g=>g.githubAccessSource==='shared').map(g=>g.botId),bot.id])],expectedVersion:connection.version})}
  return <section className="cn-section cn-rule"><div className="cn-section-heading"><div><h4>{bot.name}</h4><p className="cn-help cn-access-summary">{inherited?<Link size={14} aria-hidden="true"/>:<Settings2 size={14} aria-hidden="true"/>}{inherited?'Shared access':accessLabel(policy)==='No access'?'No access':'Custom access'}{accessLabel(policy)!=='No access'&&` · ${policy.repositoryIds.length} repositories · ${accessLabel(policy)}`}</p></div><div className="cn-actions">{!inherited&&shared&&<Button disabled={!!action.busy||action.error?.code==='unconfirmed'} onClick={()=>void action.run('Saving',inherit,'Bot now inherits shared access.')}>Use shared access</Button>}<Button disabled={!!action.busy} onClick={()=>setEditing(!editing)}>{editing?'Close':inherited?'Customize':'Edit'}</Button></div></div>
    {editing&&<GitHubAccessForm connection={connection} repositories={repositories} initial={policy} onCancel={()=>setEditing(false)} onSave={(next,_ids,version)=>actions.saveGithubAccess(connection.id,{...next,kind:'custom',botIds:[bot.id],expectedVersion:version})}/>}
    {action.error&&<Notice error>{action.error.message}</Notice>}
  </section>
}
