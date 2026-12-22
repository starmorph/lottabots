import {EncryptionNotice} from './encryption-notice'
import {protectBotSecret} from '../lib/bot-secret'
import {SelectField} from './select-field'
import {BotVaultManager} from './bot-secret-cards'
import {useRef,useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import type {BotCredentialState,CredentialMetadata} from '../../shared/contracts/bot-credentials'
import {usePrivateSession} from './private-session'
import './bot-secrets.css'

export function BotSecrets({bot}:{bot:{id:string;name:string;workspace?:{stopped:boolean}|null}}){
 const {scope}=usePrivateSession(),lock=useRef(false),field=useRef<HTMLInputElement>(null),form=useRef<HTMLFormElement>(null)
 const [busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState(''),[editing,setEditing]=useState<CredentialMetadata|null|undefined>(undefined),[remove,setRemove]=useState<string|null>(null),[uncertain,setUncertain]=useState(false)
 const [bearer,setBearer]=useState('yes')
 const active=()=>{try{scope.assertActive();return true}catch{return false}}
 const path=`/api/bots/${encodeURIComponent(bot.id)}/credentials`
 const query=useQuery({queryKey:['bot-secrets',bot.id],queryFn:({signal})=>scope.json<BotCredentialState>(path,undefined,signal),retry:false})
 const ready=query.data?.status==='ready'&&query.data.available!==false&&!uncertain
 async function write(action:string,payload:Record<string,unknown>,value?:string){
  if(lock.current)return
  lock.current=true;setBusy(true);setError('');setNotice('')
  try{
   const metadata={...payload,...(action==='reconcile'?{}:{requestId:crypto.randomUUID()})}
   const body=value?await protectBotSecret(scope,path,action,metadata,value):metadata
   await scope.json(path+'/'+action,body);scope.assertActive()
   setEditing(undefined);setRemove(null);setUncertain(false);setNotice(action==='delete'?'Credential removal accepted.':action==='setup'?'Isolated sandbox prepared.':action==='reconcile'?'Saved state reviewed. No operation was repeated.':'Saved in Render. Changes may take time to reach the gateway.')
  }catch(e){if(active()){setError(e instanceof Error?e.message:'The change could not be confirmed.');setUncertain(true)}}
  finally{form.current?.reset();lock.current=false;if(active()){setBusy(false);await query.refetch()}}
 }
 function submit(event:React.FormEvent<HTMLFormElement>){
  event.preventDefault();const data=new FormData(event.currentTarget)
  const credential:CredentialMetadata={id:String(data.get('name')),domain:String(data.get('domain')),enabled:data.get('enabled')==='on',methods:String(data.get('methods')).split(',').map(s=>s.trim()).filter(Boolean),paths:String(data.get('paths')).split('\n').map(s=>s.trim()).filter(Boolean),injection:{type:'header',name:String(data.get('header')), ...(bearer==='yes'?{template:'Bearer ${SECRET}'}:{})}}
  const value=field.current?.value
  // Keep the value out of React Query mutation caches, drafts, and browser storage.
  void write(editing?'update':'create',{credential},value)
  event.currentTarget.reset()
 }
 return <><BotVaultManager botId={bot.id} botName={bot.name}/>{query.data?.configured&&<details className="bot-secrets"><summary>Advanced API access</summary><div className="secrets-content">
  <p>API access for {bot.name} only. Values are stored in Render and cannot be revealed here.</p>
   {query.isPending&&<p role="status">Loading secrets…</p>}
  {query.error&&<p role="alert">{query.error.message}</p>}
  {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  <button type="button" disabled={busy||query.isFetching} onClick={()=>void query.refetch()}>Refresh</button>

  {query.data?.message&&<p role="alert">{query.data.message}</p>}
  {query.data?.groupName&&<details><summary>Render group</summary><p>{query.data.groupId||'Creation not confirmed'}</p><p>{query.data.groupName}</p><p>Use this group to review the saved configuration with the Render CLI.</p></details>}
  {(uncertain||query.data?.status==='unknown'||query.data?.status==='pending')&&<div><p>A change needs review. Check the saved configuration in Render before continuing. Nothing will be retried automatically.</p><button disabled={busy} onClick={()=>void write('reconcile',{reviewed:true})}>I reviewed the saved state</button></div>}
  {query.data?.credentials.map(item=><article key={item.id}><strong>{item.id}</strong><p>{item.domain} · {item.enabled?'Enabled':'Disabled'}</p><p>{item.methods.join(', ')||'All methods'} · {item.paths.join(', ')||'All paths'}</p><div className="secrets-actions"><button disabled={busy||!ready} onClick={()=>{setEditing(item);setBearer(item.injection.template==='Bearer ${SECRET}'?'yes':'no');setRemove(null)}}>Replace or edit</button><button disabled={busy||!ready} onClick={()=>setRemove(item.id)}>Remove</button></div>{remove===item.id&&<div><p>Remove this bot’s access through {item.id}?</p><button disabled={busy} onClick={()=>void write('delete',{id:item.id})}>Remove credential</button><button disabled={busy} onClick={()=>setRemove(null)}>Cancel</button></div>}</article>)}
  {ready&&editing===undefined&&<button disabled={busy} onClick={()=>{setEditing(null);setBearer('yes');setRemove(null)}}>Add secret</button>}
  {editing!==undefined&&<form ref={form} key={editing?.id||'new'} onSubmit={submit} autoComplete="off">
   <label>Name<input name="name" required maxLength={100} defaultValue={editing?.id||''} readOnly={!!editing} disabled={busy}/></label>
   <label>API hostname<input name="domain" placeholder="api.github.com" required defaultValue={editing?.domain||''} disabled={busy}/></label>
   <label>HTTP methods<input name="methods" placeholder="GET, POST" defaultValue={editing?.methods.join(', ')||'GET'} disabled={busy}/></label>
   <label>Exact paths, one per line<textarea name="paths" placeholder="/user" defaultValue={editing?.paths.join('\n')||''} disabled={busy}/></label>
   <p>Blank methods or paths allow all. Restrict access to the operations this bot needs.</p>
   <label>Header<input name="header" required defaultValue={editing?.injection.name||'Authorization'} disabled={busy}/></label>
   <label><input type="checkbox" name="enabled" defaultChecked={editing?.enabled??true} disabled={busy}/>Enable credential</label>
   <SelectField label="Value format" value={bearer} onChange={setBearer} disabled={busy} options={[{value:'yes',label:'Bearer token'},{value:'no',label:'Raw API key'}]}/>
   <label>{editing?'Replacement secret (leave blank to keep)':'Secret'}<input ref={field} type="password" autoComplete="new-password" required={!editing} maxLength={5120} disabled={busy} spellCheck={false}/></label>
   <EncryptionNotice/>
   <small>The app decrypts the secret briefly to send it to Render’s sandbox credential service.</small>
   <div className="secrets-actions"><button type="submit" disabled={busy||!ready}>{busy?'Saving…':'Save securely'}</button><button type="button" disabled={busy} onClick={()=>{form.current?.reset();setEditing(undefined)}}>Cancel</button></div>
  </form>}
 </div></details>}</>
}
