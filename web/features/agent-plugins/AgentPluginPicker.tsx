import {useQuery,useQueryClient} from '@tanstack/react-query'
import {usePrivateSession} from '../../components/private-session'
import {LoadingLabel} from '../../components/loading'
import {HubPluginCard} from './HubPluginCard'
import {GitHubPluginCard} from './GitHubPluginCard'
import type {ConnectionsSnapshot} from '../connections/contracts'
import './agent-plugins.css'

export function AgentPluginPicker({botId,botName}:{botId:string;botName:string}){
 const {scope}=usePrivateSession(),client=useQueryClient()
 const connections=useQuery({queryKey:['agent-plugin-connections',botId],queryFn:()=>scope.json<ConnectionsSnapshot>('/api/connections'),refetchInterval:5000})
 const refresh=async()=>{await client.invalidateQueries({queryKey:['agent-plugin-connections',botId]});scope.assertActive()}
 const supported=['linear','notion'] as const
 const available=supported.filter(id=>connections.data?.plugins.some(p=>p.id===id&&p.connections.some(c=>c.id===id&&c.availability==='available'))||connections.data?.connections.some(c=>c.pluginId===id&&c.definitionId===id&&c.status==='connected'&&(!c.botId||c.botId===botId)))
 const github=connections.data?.connections.find(c=>c.pluginId==='github'&&c.definitionId==='github-app'&&(!c.botId||c.botId===botId)&&c.tools.some(t=>t.name.startsWith('github_mcp_')))
 const slack=connections.data?.connections.some(c=>c.pluginId==='slack'&&c.definitionId==='slack'&&(!c.botId||c.botId===botId)&&c.tools.some(t=>t.effect==='read'))
 return <div className="ap-picker">
  <div className="bot-settings-section-heading"><h3>Plugins</h3><p>Hub apps {botName} can use, and how much it can do in each.</p></div>
  {connections.isPending&&<LoadingLabel>Loading connections…</LoadingLabel>}
  {connections.error&&<p role="alert" className="error">{connections.error.message}</p>}
  {connections.data&&(github||slack||!!available.length)&&<div className="ap-list" role="list" aria-label="Apps">
  {github&&<GitHubPluginCard botId={botId} botName={botName} connection={github} refresh={refresh}/>}
  {connections.data&&available.map(pluginId=><HubPluginCard key={pluginId} pluginId={pluginId} botId={botId} botName={botName} data={connections.data} refresh={refresh}/>)}
  {connections.data&&slack&&<HubPluginCard pluginId="slack" botId={botId} botName={botName} data={connections.data} refresh={refresh}/>}
  </div>}
  {connections.data&&!available.length&&!github&&!slack&&!connections.error&&<p className="list-empty">No apps are available to connect yet.</p>}
 </div>
}
