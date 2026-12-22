import {consentUrl} from '../../lib/auth'
import {useState,type ReactNode} from 'react'
import {useMutation} from '@tanstack/react-query'
import {usePrivateSession} from '../../components/private-session'
import {SelectField} from '../../components/select-field'
import {LoadingLabel} from '../../components/loading'
import {ChoiceGroup} from '../../components/settings-list'
import {AppIcon} from '../connections/AppIcon'
import type {ConnectionsSnapshot,WorkspaceConnection} from '../connections/contracts'

/** Uses the hub's existing OAuth and grant controls; no separate agent login. */
export function HubPluginCard({pluginId,botId,botName,data,refresh}:{pluginId:'linear'|'notion'|'slack';botId:string;botName:string;data:ConnectionsSnapshot;refresh:()=>Promise<void>}){
 const {scope}=usePrivateSession()
 const [selected,setSelected]=useState('')
 const plugin=data.plugins.find(p=>p.id===pluginId)
 const choices=data.connections.filter(c=>c.pluginId===pluginId&&c.definitionId===pluginId&&(!c.botId||c.botId===botId))
 const connection=choices.find(c=>c.id===selected)??choices.find(c=>c.status==='connected')??choices[0]
 const name=pluginId==='linear'?'Linear':pluginId==='notion'?'Notion':'Slack'
 const grant=connection?.grants.find(g=>g.botId===botId)
 const writable=pluginId!=='slack'&&connection?.tools.some(t=>t.effect==='write')===true
 const ready=plugin?.connections.some(d=>d.id===pluginId&&d.availability==='available')===true
 const action=useMutation({mutationFn:async(value:'connect'|'off'|'read'|'write')=>{
   if(value==='connect'){
     let target=connection
     if(!target){
       await scope.json('/api/plugins/install',{pluginId})
       target=await scope.json<WorkspaceConnection>('/api/connections',{pluginId,definitionId:pluginId,authProfile:'oauth',trusted:true})
       setSelected(target.id)
       await refresh()
     }
     const result=await scope.json<{authorizationUrl?:string}>(`/api/connections/${target.id}/connect`,{})
     if(!result.authorizationUrl)throw new Error('The service did not return a sign-in address.')
     scope.assertActive()
     window.location.assign(consentUrl(result.authorizationUrl))
     return
   }
   if(!connection)throw new Error(`Connect ${name} first.`)
   await scope.json(`/api/connections/${connection.id}/grants`,{botId,tools:value==='off'?[]:connection.tools.filter(t=>value==='write'||t.effect==='read').map(t=>t.name),allowWrites:value==='write'})
   await refresh()
 },onError:()=>void refresh()})
 const access:'off'|'read'|'write'=!grant?.tools.length?'off':grant.allowWrites?'write':'read'
 const connected=connection?.status==='connected'
 const description=pluginId==='linear'?'Issues, projects and comments':pluginId==='notion'?'Pages and databases':'Channels and threads'
 return <section className="ap-item" aria-label={`${name} connection`}>
  <PluginRow pluginId={pluginId} name={name} connected={connected} meta={connected?description:ready?`${description} · Not connected`:plugin?.statusMessage??'Not available on this Bot Hub'}>
   {connected
    ?<ChoiceGroup label={`${botName}’s ${name} access`} value={access} disabled={action.isPending} onChange={value=>action.mutate(value)} options={[{value:'off',label:'None'},{value:'read',label:'Read'},...(writable?[{value:'write' as const,label:'Read & write'}]:[])]}/>
    :<button type="button" className="button small" disabled={!ready||action.isPending} onClick={()=>action.mutate('connect')}>{action.isPending?<LoadingLabel>Connecting…</LoadingLabel>:connection?'Reconnect':'Connect'}</button>}
  </PluginRow>
  {choices.length>1&&<SelectField label={`${name} account`} value={connection?.id??''} options={choices.map(c=>({value:c.id,label:c.name}))} onChange={setSelected} disabled={action.isPending}/>}
  {action.error&&<p role="alert" className="error">{action.error.message}</p>}
 </section>
}

/** One app row: icon, name with status, a short detail line and its control on the right. */
export function PluginRow({pluginId,name,connected,meta,children}:{pluginId:string;name:string;connected:boolean;meta:string;children:ReactNode}){
 return <div className="list-row">
  <AppIcon pluginId={pluginId}/>
  <div className="list-row-main">
   <div className="list-row-title"><span>{name}</span>{connected&&<span className="workspace-trigger-status active">Connected</span>}</div>
   <span className="list-row-meta">{meta}</span>
  </div>
  <div className="list-row-end">{children}</div>
 </div>
}
