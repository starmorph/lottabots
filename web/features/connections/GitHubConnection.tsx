import {useState} from 'react'
import {ChevronDown} from 'lucide-react'
import type {ConnectionBot,ConnectionsActions,WorkspaceConnection} from './contracts'
import {AppIcon} from './AppIcon'
import {Button,Notice,Status,useAction} from './ConnectionControls'
import {GitHubAccessManager} from './GitHubAccessManager'

export function GitHubConnection({connection,bots,actions}:{connection:WorkspaceConnection;bots:ConnectionBot[];actions:ConnectionsActions}){
  const [confirmDisconnect,setConfirmDisconnect]=useState(false)
  const action=useAction()
  const connected=connection.status==='connected'
  return <div className="cn-stack cn-github">
    <div className="cn-detail-heading"><AppIcon pluginId="github" large/><div><h3>GitHub: your account</h3><Status connection={connection}/></div></div>
    <p className="cn-copy">Bots use your GitHub permissions, limited to repositories allowed by the GitHub App and the access you grant each bot. Actions are authorized through your account.</p>
    {!connected?<section className="cn-section"><h4>{connection.status==='reconnect_required'?'Reconnect your GitHub account':'Connect your GitHub account'}</h4><p className="cn-copy">Then choose repositories and what each bot can do.</p><div className="cn-actions"><Button primary disabled={!!action.busy||connection.status==='connecting'||action.error?.code==='unconfirmed'} onClick={()=>void action.run('Connecting',()=>actions.connect(connection.id,{}))}>{action.busy?'Connecting…':'Continue with GitHub'}</Button>{connection.status==='connecting'&&<Button onClick={()=>void action.run('Refreshing',actions.refresh)}>Check status</Button>}</div></section>:<>
      <GitHubAccessManager connection={connection} bots={bots} actions={actions}/>
    </>}
    {action.error&&<Notice error>{action.error.message}</Notice>}{action.notice&&<Notice>{action.notice}</Notice>}
    <details className="cn-disclosure cn-rule"><summary>Connection settings<ChevronDown size={14}/></summary><div className="cn-stack"><p className="cn-help">{connection.unattended ? 'GitHub stays connected across app restarts. Disconnect here to remove saved access.' : 'GitHub access is temporary on this installation. Reconnect when authorization expires.'} GitHub repository permissions and branch rules still apply.</p><div className="cn-actions">{connected&&<Button disabled={!!action.busy} onClick={()=>void action.run('Checking',()=>actions.check(connection.id),'GitHub connection is working.')}>Check connection</Button>}{connection.status!=='not_connected'&&<Button disabled={!!action.busy} onClick={()=>setConfirmDisconnect(true)}>Disconnect</Button>}</div>
      {confirmDisconnect&&<div className="cn-note cn-stack"><p>Disconnect GitHub? Bots will lose repository access.</p><div className="cn-actions"><Button disabled={!!action.busy} onClick={()=>setConfirmDisconnect(false)}>Cancel</Button><Button disabled={!!action.busy} onClick={()=>void action.run('Disconnecting',()=>actions.disconnect(connection.id)).then(ok=>{if(ok)setConfirmDisconnect(false)})}>Confirm disconnect</Button></div></div>}
    </div></details>
  </div>
}
