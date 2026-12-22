import {useState} from 'react'
import {PluginRow} from './HubPluginCard'
import {ConnectionsDialog} from '../connections/ConnectionsPanel'
import type {WorkspaceConnection} from '../connections/contracts'

export function GitHubPluginCard({botId,botName,connection,refresh}:{botId:string;botName:string;connection:WorkspaceConnection;refresh:()=>Promise<void>}){
 const [open,setOpen]=useState(false)
 return <section className="ap-item" aria-label="GitHub connection">
  <PluginRow pluginId="github" name="GitHub" connected={connection.status==='connected'} meta={connection.status==='connected'?'Issues, pull requests and Actions in chosen repositories':'Reconnect required'}>
   <button type="button" className="button small" onClick={()=>setOpen(true)}>Manage</button>
  </PluginRow>
  {open&&<ConnectionsDialog bots={[{id:botId,name:botName}]} setupTarget={{pluginId:'github',definitionId:'github-app',connectionId:connection.id}} onClose={()=>{setOpen(false);void refresh()}}/>}
 </section>
}
