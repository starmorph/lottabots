import {useId,useState} from 'react'
import {ChevronDown} from 'lucide-react'
import type {GitHubAccessPolicy,GitHubRepository} from '../../../shared/contracts/github'
import {GITHUB_REPOSITORY_LIMIT} from '../../../shared/contracts/github'
import type {ConnectionBot,WorkspaceConnection} from './contracts'
import {Button,Notice,useAction} from './ConnectionControls'
import {SelectField} from '../../components/select-field'
import {GitHubRepositories} from './GitHubRepositories'

export function accessLabel(policy:GitHubAccessPolicy) {
  if(!policy.tools.length&&policy.gitAccess==='none')return 'No access'
  return policy.gitAccess==='write'||policy.allowWrites?'Read and edit':'Read only'
}
export function GitHubAccessForm({connection,repositories,initial,bots,initialBotIds,onSave,onCancel}:{connection:WorkspaceConnection;repositories:GitHubRepository[];initial:GitHubAccessPolicy;bots?:ConnectionBot[];initialBotIds?:string[];onSave:(policy:GitHubAccessPolicy,botIds:string[],version:number)=>Promise<void>;onCancel:()=>void}) {
  const [policy,setPolicy]=useState(initial),[botIds,setBotIds]=useState(initialBotIds??[]),[version]=useState(connection.version)
  const group=useId(),action=useAction()
  const preset=policy.gitAccess==='none'&&!policy.tools.length?'none':(['read','write'].includes(policy.gitAccess)&&JSON.stringify([...policy.tools].sort())===JSON.stringify(connection.tools.filter(t=>t.effect==='read'||policy.gitAccess==='write').map(t=>t.name).sort()))?policy.gitAccess:'custom'
  const writes=policy.gitAccess==='write'||connection.tools.some(t=>t.effect==='write'&&policy.tools.includes(t.name))
  const unavailable=policy.repositoryIds.some(id=>!repositories.some(repo=>repo.id===id))
  const stale=version!==connection.version
  const choose=(value:'none'|'read'|'write')=>setPolicy(current=>({...current,gitAccess:value,tools:value==='none'?[]:connection.tools.filter(t=>t.effect==='read'||value==='write').map(t=>t.name),allowWrites:false}))
  return <fieldset className="cn-bot-access cn-stack" disabled={!!action.busy}><legend className="cn-sr-only">Configure GitHub access</legend>
    <GitHubRepositories repositories={repositories} selected={policy.repositoryIds} onChange={repositoryIds=>setPolicy(current=>({...current,repositoryIds}))}/>
    <div className="cn-access-levels" role="radiogroup" aria-label="GitHub access level">{(['none','read','write'] as const).map(value=><label key={value} className="cn-access-level" data-selected={preset===value}><input type="radio" name={group} checked={preset===value} onChange={()=>choose(value)}/><strong>{value==='none'?'No access':value==='read'?'Read only':'Read and edit'}</strong><span>{value==='none'?'Remove access':value==='read'?'Read code, issues, PRs and Actions':'Also push code and edit issues and PRs'}</span></label>)}</div>
    {writes&&<label className="cn-checkbox cn-write-confirm"><input type="checkbox" checked={policy.allowWrites} onChange={e=>setPolicy(current=>({...current,allowWrites:e.target.checked}))}/><span>Allow writes to the selected repositories.</span></label>}
    <details className="cn-disclosure"><summary>Advanced permissions<ChevronDown size={14}/></summary><div className="cn-stack">
      <SelectField label="Git access" value={policy.gitAccess} onChange={value=>setPolicy(current=>({...current,gitAccess:value==='write'?'write':value==='read'?'read':'none',allowWrites:false}))} options={[{value:'none',label:'No Git access'},{value:'read',label:'Clone and fetch'},{value:'write',label:'Clone, fetch and push'}]}/>
      {connection.tools.map(tool=><label key={tool.name} className="cn-checkbox"><input type="checkbox" checked={policy.tools.includes(tool.name)} onChange={e=>setPolicy(current=>({...current,tools:e.target.checked?[...current.tools,tool.name]:current.tools.filter(name=>name!==tool.name),allowWrites:false}))}/><span>{tool.name}</span></label>)}
    </div></details>
    {bots&&<section className="cn-stack"><div className="cn-section-heading"><h4>Bots using shared access</h4><button type="button" className="cn-link" onClick={()=>setBotIds(botIds.length===bots.length?[]:bots.map(bot=>bot.id))}>{botIds.length===bots.length?'Deselect all bots':`Select all bots (${bots.length})`}</button></div>
      <p className="cn-help">Selected bots stay linked. Future shared changes apply to them. Deselecting a linked bot removes its GitHub access; custom bots stay unchanged.</p>
      {bots.map(bot=><label className="cn-checkbox" key={bot.id}><input type="checkbox" checked={botIds.includes(bot.id)} onChange={e=>setBotIds(e.target.checked?[...botIds,bot.id]:botIds.filter(id=>id!==bot.id))}/><span>{bot.name}</span></label>)}
    </section>}
    {stale&&<Notice>Access changed while you were editing. Cancel and reopen to review the latest setup.</Notice>}
    {bots&&<p className="cn-copy">Save {policy.repositoryIds.length} repositories with {accessLabel(policy).toLowerCase()} for {botIds.length} linked {botIds.length===1?'bot':'bots'}. This replaces their current GitHub access.</p>}
    <div className="cn-actions"><Button primary disabled={stale||unavailable||policy.repositoryIds.length>GITHUB_REPOSITORY_LIMIT||(preset!=='none'&&!policy.repositoryIds.length)||(writes&&!policy.allowWrites)||action.error?.code==='unconfirmed'} onClick={()=>void action.run('Saving',()=>onSave({...policy,allowWrites:writes&&policy.allowWrites},botIds,version)).then(ok=>{if(ok)onCancel()})}>{action.busy?'Saving…':bots?'Save shared access':'Save custom access'}</Button><Button onClick={onCancel}>Cancel</Button></div>
    {action.error&&<Notice error>{action.error.message}</Notice>}
  </fieldset>
}
