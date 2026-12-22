import {EncryptionNotice} from './encryption-notice'
import {protectBotSecret} from '../lib/bot-secret'
import {repairInterval} from '../lib/live-queries';
import {RefreshButton} from './refresh-button'
import {useRef,useState} from 'react'
import {useQuery,useQueryClient} from '@tanstack/react-query'
import {KeyRound} from 'lucide-react'
import type {Workspace} from '../../shared/contracts/workspace'
import type {BotCredentialState} from '../../shared/contracts/bot-credentials'
import type {SecretRequest,VaultState,SecretSubmission} from '../../shared/contracts/vault'
import {usePrivateSession} from './private-session'
import {Icon} from './ui'
import {ApiError} from '../lib/api'
import './bot-secret-cards.css'

/** Separate from the message composer: values never become messages or drafts. */
type Props={botId:string;botName:string}
export function BotSecretCards(props:Props){return <SecretPanel {...props} manager={false}/>}
export function BotVaultManager(props:Props){return <SecretPanel {...props} manager/>}
function SecretPanel({botId,botName,manager}:Props&{manager:boolean}){
 const {scope}=usePrivateSession(),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false),locked=useRef(false),cancelled=useRef(false),[expanded,setExpanded]=useState(false)
 const client=useQueryClient()
 const path=`/api/bots/${encodeURIComponent(botId)}/vault`
 const query=useQuery({queryKey:['bot-vault',botId],queryFn:({signal})=>scope.json<VaultState>(path,undefined,signal),retry:false,refetchInterval:()=>repairInterval(scope,5000)})
 async function operate(action:string,input:Record<string,unknown>,value?:string){
  if(locked.current)return false
  locked.current=true;cancelled.current=false;setBusy(true);setNotice('')
  try{
   let replaceSandbox=false
   if(!query.data?.capabilities?.automaticConnection){setNotice('The server update is finishing. Secret controls will be ready shortly.');return false}
   if(action==='connect'||(action==='save'&&query.data.requests.some(r=>r.id===input.id&&r.kind==='http-header'))){
    const broker=await scope.json<BotCredentialState>(`/api/bots/${encodeURIComponent(botId)}/credentials`);scope.assertActive()
    if(broker.status==='unconfigured'){
     const state=await scope.json<Workspace>('/api/state');scope.assertActive()
     const current=state.bots.find(bot=>bot.id===botId)
     if(current?.workspace&&!current.workspace.stopped){
      if(!window.confirm(`Connect this API credential to ${botName}? This first connection replaces its sandbox and interrupts any running work. Chat, shared files and saved skills are kept; the browser session is not.`)){cancelled.current=true;return false}
      replaceSandbox=true
      if(action==='connect'){setNotice('Stopping the old sandbox…');await scope.json(`/api/bots/${encodeURIComponent(botId)}/stop`,{});scope.assertActive()}
     }
     setNotice('Setting up private API access…')
    }
   }
   const payload=action==='save'?await protectBotSecret(scope,path,action,{...input,...(replaceSandbox?{deferConnection:true}:{})},value??''):input
   const response=await scope.json<SecretSubmission>(path+'/'+action,payload);scope.assertActive()
   if(action==='save'&&replaceSandbox){
    setNotice('Saved. Preparing private API access…');await scope.json(`/api/bots/${encodeURIComponent(botId)}/stop`,{});scope.assertActive()
    await scope.json(path+'/connect',{id:response.secret.id});scope.assertActive()
   }
   setNotice('');if(action==='save'&&response.connectionError)setNotice(response.connectionError);else if(action==='replace')setNotice('The replacement input is ready in chat.');else if(action!=='save'&&action!=='cancel')setNotice(action==='disconnect'?'Disconnected. The encrypted value is still stored.':action==='delete'?'Removed from this bot. The provider key is not revoked.':action==='connect'?`Connected. Message ${botName} to continue.`:'Saved state reviewed.');await client.invalidateQueries({queryKey:['workspace']});return true}
  catch(error){try{scope.assertActive();setNotice(error instanceof ApiError?error.message:'Could not confirm the change. Refresh to check its saved state.')}catch{/* Session teardown clears the form. */}return false}
  finally{locked.current=false;try{scope.assertActive();setBusy(false);await query.refetch()}catch{/* Disposed session. */}}
 }
 const requests=query.data?.requests.filter(r=>r.status==='pending'&&r.expiresAt>Date.now())||[]
 const secrets=query.data?.secrets||[],request=requests[0]
 if(!manager&&!request&&!notice)return null
 return <section className="bot-secret-cards" aria-label={`Secrets for ${botName}`}>
 {!manager&&request&&<SecretCapture key={request.id} request={request} botName={botName} busy={busy||!query.data?.capabilities?.automaticConnection} remaining={requests.length-1} save={async value=>(await operate('save',{id:request.id},value))?'saved':cancelled.current?'cancelled':'unknown'} cancel={()=>void operate('cancel',{id:request.id})}/>}
 {manager&&<div className="saved-secrets"><header className="secret-manager-heading"><button type="button" className="secret-manager-toggle" aria-expanded={expanded} aria-controls={`secret-list-${botId}`} onClick={()=>setExpanded(!expanded)}><KeyRound size={16} aria-hidden="true"/><strong>Secrets</strong><span>{secrets.length} saved</span><Icon name="chevron" size={14}/></button><RefreshButton className="notes-icon" label="Refresh secrets" disabled={busy||query.isPending} onRefresh={()=>query.refetch()}/></header>
 <div className="saved-secrets-list" id={`secret-list-${botId}`} hidden={!expanded}>
 {query.error&&<p role="alert">Could not load saved secrets.</p>}
 {!secrets.length&&<p>No saved secrets. Ask {botName} for a secure input.</p>}
 {requests.length>0&&<p>A secure input is waiting in chat.</p>}
 {secrets.map(secret=><article className="vault-item" key={secret.id}><div className="vault-item-heading"><strong>{secret.name}</strong><span>{secret.kind==='text'?'Stored only':secret.status==='connected'?'Connected':secret.status==='stored'?'Not connected':'Needs review'}</span></div>
 {secret.access&&<AccessSummary request={secret}/>}
 <div className="secret-card-actions">
 {secret.status==='stored'&&<button type="button" disabled={busy} onClick={()=>void operate('replace',{id:secret.id})}>Replace</button>}
 {secret.status==='connected'&&<button type="button" disabled={busy} onClick={()=>void operate('disconnect',{id:secret.id})}>Disconnect</button>}
 {secret.kind==='http-header'&&secret.status==='stored'&&<button type="button" disabled={busy} onClick={()=>void operate('connect',{id:secret.id})}>Connect to {botName}</button>}
 {!['stored','connected'].includes(secret.status)&&<button type="button" disabled={busy} onClick={()=>void operate('review',{id:secret.id})}>Review connection</button>}
 {['stored','connected'].includes(secret.status)&&<button type="button" disabled={busy} onClick={()=>{if(window.confirm(`Remove ${secret.name} from ${botName}? This also removes its broker connection. The original provider key is not revoked.`))void operate('delete',{id:secret.id})}}>Remove</button>}
 </div></article>)}
 </div></div>}
 {!query.data?.capabilities?.automaticConnection&&(manager||request)&&<p className="secret-notice" role="status">Waiting for secret controls to be ready…</p>}
 {notice&&<p className="secret-notice" role="status">{notice}<button type="button" aria-label="Dismiss secret status" onClick={()=>setNotice('')}><Icon name="close" size={12}/></button></p>}
 </section>
}
function AccessSummary({request}:{request:{access?:SecretRequest['access']}}){const a=request.access;return a?<p className="secret-access">{a.domain} · {a.methods.join(', ')} · {a.paths.join(', ')||'All paths'}<br/>{a.injection.name} · {a.injection.template&&a.injection.template!=='${SECRET}'?a.injection.template.replace(' ${SECRET}','')+' token':'Raw value'}</p>:null}
function SecretCapture({request,botName,busy,remaining,save,cancel}:{request:SecretRequest;botName:string;busy:boolean;remaining:number;save:(value:string)=>Promise<'saved'|'cancelled'|'unknown'>;cancel:()=>void}){
 const field=useRef<HTMLInputElement>(null),form=useRef<HTMLFormElement>(null),[submitted,setSubmitted]=useState(false),[hasValue,setHasValue]=useState(false)
 return <form ref={form} className="secret-capture" autoComplete="off" onSubmit={event=>{event.preventDefault();const value=field.current?.value??'';event.currentTarget.reset();setHasValue(false);setSubmitted(true);void save(value).then(result=>{if(result==='cancelled')setSubmitted(false)})}}>
 <div className="secret-capture-heading"><KeyRound size={16} aria-hidden="true"/><span>Secrets</span>{remaining>0&&<small>{remaining} more</small>}<button type="button" aria-label={`Cancel ${request.name}`} disabled={busy} onClick={()=>{form.current?.reset();cancel()}}><Icon name="close" size={16}/></button></div>
 <label htmlFor={`secret-${request.id}`}>{request.replaces?'Replace ':''}{request.name}</label><p className="secret-purpose">{request.purpose}</p>
 <input id={`secret-${request.id}`} ref={field} type="password" placeholder="Enter secret…" autoComplete="new-password" spellCheck={false} autoCapitalize="none" required maxLength={request.kind==='http-header'?5120:65536} disabled={busy||submitted} onChange={event=>setHasValue(event.currentTarget.value.length>0)}/>
 <div className="secret-capture-footer"><EncryptionNotice/><button className="secret-submit" type="submit" disabled={busy||submitted||!hasValue}>{submitted?'Saving…':request.kind==='http-header'?'Save and use':'Save securely'}</button></div>
 <details className="secret-details"><summary>Details</summary><p>Your browser encrypts this secret. The app decrypts it briefly to store it in the vault for {botName} only. The value stays out of chat and model inputs. {request.kind==='http-header'?'Saving connects this credential to this bot for the API access shown below. If its sandbox needs replacing, you will be asked first.':'Encrypted storage only; no runtime access.'}</p><AccessSummary request={request}/></details>
 {submitted&&<p className="secret-notice" role="status">Checking saved state. If saving failed, cancel and request a new input.</p>}
 </form>
}
