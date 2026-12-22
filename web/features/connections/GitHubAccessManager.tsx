import {useCallback,useEffect,useRef,useState} from 'react'
import {ArrowUpRight,Link,RefreshCw} from 'lucide-react'
import type {GitHubSelection} from '../../../shared/contracts/github'
import type {ConnectionBot,ConnectionsActions,WorkspaceConnection} from './contracts'
import {Button,Notice} from './ConnectionControls'
import {GitHubAccessForm,accessLabel} from './GitHubAccessForm'
import {GitHubBotAccess} from './GitHubBotAccess'

export function GitHubAccessManager({connection,bots,actions}:{connection:WorkspaceConnection;bots:ConnectionBot[];actions:ConnectionsActions}) {
  const [catalog,setCatalog]=useState<GitHubSelection|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[editing,setEditing]=useState(false)
  const sequence=useRef(0)
  const load=useCallback(async()=>{const attempt=++sequence.current;setBusy(true);setError('');try{const next=await actions.repositories(connection.id);if(attempt===sequence.current)setCatalog(next)}catch{if(attempt===sequence.current)setError('Could not load GitHub repositories. Refresh or reconnect your account.')}finally{if(attempt===sequence.current)setBusy(false)}},[actions,connection.id])
  useEffect(()=>{void load();return()=>{++sequence.current}},[load])
  const shared=connection.githubSharedAccess,subscribers=connection.grants.filter(grant=>grant.githubAccessSource==='shared').map(grant=>grant.botId)
  return <div className="cn-stack"><div className="cn-section-heading"><p className="cn-help">{catalog?`${catalog.repositories.length} repositories available`:'Loading repositories…'}</p><div className="cn-actions">{catalog&&<a className="cn-link" href={catalog.installUrl} target="_blank" rel="noreferrer">Manage on GitHub<ArrowUpRight size={13}/></a>}<Button aria-label="Reload repositories" disabled={busy} onClick={()=>void load()}><RefreshCw size={14} aria-hidden="true"/></Button></div></div>
    {error&&<Notice error>{error}</Notice>}
    {catalog&&<><section className="cn-section cn-shared-access"><div className="cn-section-heading"><h4><Link size={16} aria-hidden="true"/> Shared GitHub access</h4>{!editing&&<Button primary={!shared} onClick={()=>setEditing(true)}>{shared?'Edit shared access':'Set up shared access'}</Button>}</div><p className="cn-copy">Choose repositories and permissions once. Bots that inherit this setup stay in sync when you change it.</p>
      {shared&&<p className="cn-copy">{shared.repositoryIds.length} repositories · {accessLabel(shared)} · {subscribers.length} linked {subscribers.length===1?'bot':'bots'}</p>}
      {editing&&<GitHubAccessForm connection={connection} repositories={catalog.repositories} initial={shared??{repositoryIds:connection.repositoryIds??[],gitAccess:'read',tools:connection.tools.filter(tool=>tool.effect==='read').map(tool=>tool.name),allowWrites:false}} bots={bots} initialBotIds={subscribers} onCancel={()=>setEditing(false)} onSave={(policy,botIds,version)=>actions.saveGithubAccess(connection.id,{...policy,kind:'shared',botIds,expectedVersion:version})}/>}
    </section>
    <section className="cn-section" aria-label="GitHub bot access"><h4>Your bots</h4>{!bots.length?<p className="cn-copy">Create a bot, then choose shared or custom access here.</p>:bots.map(bot=><GitHubBotAccess key={bot.id} bot={bot} connection={connection} repositories={catalog.repositories} actions={actions}/>)}</section></>}
  </div>
}
