import {useRef,useState} from 'react'
import {SelectField} from './select-field'
import {Icon} from './icons'
import './slack-settings.css'
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {usePrivateApi} from './private-session'
import {parseSlackSettings,slackPreferences,type SlackSettings,type SlackPreferences,type SlackSignInFailure} from '../../shared/contracts/slack'
import {isRecord} from '../../shared/contracts/validation'

export function useSlackSettings(){
 const api=usePrivateApi()
 return useQuery({queryKey:['slack-settings'],queryFn:async()=>parseSlackSettings(await api('/api/slack')),refetchInterval:5000})
}

/** Starts Sign in with Slack. Only a slack.com authorization page is ever opened. */
export function useSlackConnect(returnTo:'connections'|'onboarding'='connections'){
 const api=usePrivateApi()
 return useMutation({mutationFn:async()=>{
  const result:unknown=await api('/api/slack/connect',returnTo==='onboarding'?{returnTo}:{})
  if(!isRecord(result)||typeof result.authorizationUrl!=='string'||!result.authorizationUrl.startsWith('https://slack.com/'))throw new Error(SIGN_IN_FAILURES.failed)
  window.location.assign(result.authorizationUrl)
 }})
}

export function SlackSettingsPanel({signInFailure=null}:{signInFailure?:SlackSignInFailure|null}={}){
 const api=usePrivateApi(),client=useQueryClient()
 const query=useSlackSettings()
 const disconnect=useMutation({mutationFn:()=>api('/api/slack/disconnect',{}),onSuccess:()=>{void client.invalidateQueries({queryKey:['slack-settings']})}})
 if(query.isPending)return <p role="status">Loading Slack settings…</p>
 if(query.isError)return <p role="alert" className="error">Slack settings are unavailable. Individual LottaBots sign-in is required.</p>
 const state=query.data
 if(!state.configured)return <p>Slack is not connected to this LottaBots installation yet. Your administrator needs to complete the Slack app setup.</p>
 return <div className="flex flex-col gap-5 slack-connection-settings">
  <p>Talk to your bots through <strong>LottaBots</strong>. Each Slack thread has its own conversation, using the bot’s shared instructions and tools. Your private chats and connected accounts stay separate.</p>
  {state.linked?<div className="slack-linked"><p><Icon name="check" size={16}/>Your Slack account is linked <span className="slack-linked-id">Slack ID {state.linked.userId}</span></p><button className="button" disabled={disconnect.isPending} onClick={()=>disconnect.mutate()}>Disconnect Slack</button></div>:<SlackLinkSteps state={state} failure={signInFailure}/>}
  {disconnect.error&&<p role="alert" className="error">{disconnect.error.message}</p>}
  {state.linked&&<SlackPreferencesForm key={`${state.linked.userId}:${state.linked.linkedAt}`} state={state}/>}
  {state.deliveries.some(item=>['uncertain','blocked','sending'].includes(item.status))&&<p role="status">Some Slack replies could not be confirmed. They will not be resent automatically. Open the conversation in LottaBots to read its results.</p>}
 </div>
}
export const SIGN_IN_FAILURES:Record<SlackSignInFailure,string>={
 unavailable:'Connecting with Slack is not available right now. Use a link code instead.',
 expired:'That Slack sign-in expired or was started in another window. Try again.',
 denied:'Slack sign-in was cancelled. Try again when you are ready.',
 wrong_workspace:'That Slack account belongs to a different workspace. Sign in to the workspace where the app is installed.',
 already_linked:"Your LottaBots account is already linked to Slack.",
 in_use:"That Slack account is already linked to another LottaBots account.",
 failed:'Slack sign-in did not finish. Try again.',
}
/** One click when Sign in with Slack is configured; otherwise the DM code. */
function SlackLinkSteps({state,failure}:{state:SlackSettings;failure:SlackSignInFailure|null}){
 const [manual,setManual]=useState(false)
 const connect=useSlackConnect()
 if(!state.signIn||manual)return <SlackCodeSteps state={state} onBack={state.signIn?()=>setManual(false):undefined}/>
 return <div className="slack-link">
  <p>Link your Slack account to talk to your bots in Slack and show your profile photo to coworkers.</p>
  <button type="button" className="button primary w-fit" disabled={connect.isPending} onClick={()=>connect.mutate()}>{connect.isPending?'Opening Slack…':'Connect with Slack'}</button>
  <p className="slack-link-hint">Slack only shares who you are. LottaBots can’t read your messages. <button type="button" className="slack-link-text-button" onClick={()=>setManual(true)}>Use a link code instead</button></p>
  {(connect.error||failure)&&<p role="alert" className="error">{connect.error?connect.error.message:SIGN_IN_FAILURES[failure!]}</p>}
 </div>
}
/** Linking happens in Slack: the user DMs LottaBots a one-time code. Polling flips this panel to the linked view. */
function SlackCodeSteps({state,onBack}:{state:SlackSettings;onBack?:()=>void}){
 const api=usePrivateApi(),[code,setCode]=useState<{command:string;expiresAt:number}|null>(null),[copied,setCopied]=useState<'no'|'yes'|'manual'>('no')
 const link=useMutation({mutationFn:async()=>{
  const result:unknown=await api('/api/slack/link',{})
  if(!isRecord(result)||typeof result.code!=='string'||typeof result.expiresAt!=='number')throw new Error('The link code could not be read. Get a new code.')
  return {command:`link ${result.code}`,expiresAt:result.expiresAt}
 },onSuccess:result=>{setCode(result);setCopied('no')}})
 // The settings query re-renders every few seconds, so expiry shows without its own timer.
 const expired=!!code&&Date.now()>=code.expiresAt
 const field=useRef<HTMLInputElement>(null)
 const copy=async()=>{
  if(!code)return
  // "Copied" stays until the code changes: it tells the user step 1 is done.
  try{await navigator.clipboard.writeText(code.command);setCopied('yes')}
  catch{field.current?.focus();field.current?.select();setCopied('manual')}
 }
 const slackUrl=state.teamId&&state.appId?`https://slack.com/app_redirect?app=${encodeURIComponent(state.appId)}&team=${encodeURIComponent(state.teamId)}`:''
 return <div className="slack-link">
  <p>Link your Slack account once by sending <strong>LottaBots</strong> a one-time code in a direct message.</p>
  <ol className="slack-link-steps">
   <li><span className="slack-link-step-title">Copy your link code</span>
    {code&&!expired?<>
     <div className="slack-link-code"><input ref={field} readOnly aria-label="Your Slack link code" value={code.command} onFocus={event=>event.target.select()}/><button type="button" className="button" onClick={()=>void copy()}><Icon name={copied==='yes'?'check':'copy'} size={15}/>{copied==='yes'?'Copied':'Copy'}</button></div>
     {copied==='manual'&&<p className="slack-link-hint">Selected. Press ⌘C or Ctrl+C to copy it.</p>}
     <p className="slack-link-hint">Works once, until {new Date(code.expiresAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})}. <button type="button" className="slack-link-text-button" disabled={link.isPending} onClick={()=>link.mutate()}>Get a new code</button></p>
    </>:<>
     {expired&&<p className="slack-link-hint">That code expired. Get a new one.</p>}
     <button type="button" className="button primary w-fit" disabled={link.isPending} onClick={()=>link.mutate()}>{link.isPending?'Getting code…':'Get link code'}</button>
    </>}
   </li>
   <li><span className="slack-link-step-title">Open your DM with LottaBots</span>
    {slackUrl?<a className="button w-fit" href={slackUrl} target="_blank" rel="noreferrer">Open LottaBots in Slack<Icon name="arrow" size={15}/></a>:<p className="slack-link-hint">In Slack, find <strong>LottaBots</strong> under Apps and open its Messages tab.</p>}
   </li>
   <li><span className="slack-link-step-title">Paste the code and press Enter</span>
    <p className="slack-link-hint">Send it only in that DM: whoever sends it gets linked to your LottaBots account. This page updates when Slack confirms.</p>
   </li>
  </ol>
  {link.error&&<p role="alert" className="error">{link.error.message}</p>}
  {onBack&&<p className="slack-link-hint"><button type="button" className="slack-link-text-button" onClick={onBack}>Connect with Slack instead</button></p>}
 </div>
}
function SlackPreferencesForm({state}:{state:SlackSettings}){
 const api=usePrivateApi(),client=useQueryClient(),[draft,setDraft]=useState<SlackPreferences>(state.preferences),[channelId,setChannelId]=useState(''),[channelBot,setChannelBot]=useState('')
 const [saved,setSaved]=useState(state.preferences)
 const dirty=JSON.stringify(draft)!==JSON.stringify(saved)
 const stale=state.preferences.version>saved.version
 const save=useMutation({mutationFn:async(input:SlackPreferences)=>slackPreferences(await api('/api/slack/settings',input)),onSuccess:preferences=>{
  setSaved(preferences);setDraft(preferences)
  client.setQueryData<SlackSettings>(['slack-settings'],current=>current?{...current,preferences}:current)
  void client.invalidateQueries({queryKey:['slack-settings']})
 }})
 const change=(patch:Partial<SlackPreferences>)=>{save.reset();setDraft(current=>({...current,...patch}))}
 const choices=state.bots.filter(bot=>draft.bots.some(selected=>selected.botId===bot.id))
 const toggle=(id:string,enabled:boolean)=>{
  if(enabled){
   const name=state.bots.find(bot=>bot.id===id)?.name??'bot'
   const base=name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,32)
   const stem=/^[a-z]/.test(base)&&!['link','bots','help'].includes(base)?base:'bot'
   let alias=stem,index=2
   while(draft.bots.some(bot=>bot.alias===alias))alias=`${stem}-${index++}`
   change({bots:[...draft.bots,{botId:id,alias}]});return
  }
  change({bots:draft.bots.filter(bot=>bot.botId!==id),defaultBotId:draft.defaultBotId===id?null:draft.defaultBotId,channels:draft.channels.filter(channel=>channel.botId!==id)})
 }
 return <form className="flex flex-col gap-5" onSubmit={event=>{event.preventDefault();if(dirty&&!save.isPending&&!stale)save.mutate(draft)}}>
  <fieldset className="slack-settings-fields" disabled={save.isPending}>
  <label className="slack-settings-toggle"><input type="checkbox" checked={draft.enabled} onChange={event=>change({enabled:event.target.checked})}/>Allow my Slack account to activate these bots</label>
  <div className="flex flex-col gap-3"><h4>Your bots in Slack</h4><p>Choose aliases for messages such as “sherlock investigate this”. Configure each bot’s shared instructions and tools in its sharing settings.</p>
   {state.bots.map(bot=>{const selected=draft.bots.find(item=>item.botId===bot.id);return <div key={bot.id} className="workspace-tool-card"><label className="slack-settings-toggle"><input type="checkbox" checked={!!selected} onChange={event=>toggle(bot.id,event.target.checked)}/>{bot.name}</label>{selected&&<label className="field">Slack alias<input required pattern="[a-z][a-z0-9-]{0,39}" maxLength={40} value={selected.alias} onChange={event=>change({bots:draft.bots.map(item=>item.botId===bot.id?{...item,alias:event.target.value}:item)})}/></label>}{selected&&!bot.sharedInstructions&&<p className="text-sm text-muted">This bot has no shared instructions yet. Its private instructions are not used in Slack.</p>}</div>})}
  </div>
  <SelectField label="Default bot" value={draft.defaultBotId??''} onChange={value=>change({defaultBotId:value||null})} options={[{value:'',label:'Choose by alias each time'},...choices.map(bot=>({value:bot.id,label:bot.name}))]}/>
  <div className="flex flex-col gap-3"><h4>Channel defaults</h4><p>Mention the app in any channel it has been invited to. Your request and the bot’s replies are visible to everyone in that channel. A mention uses the alias you name, then the channel’s default below, then your default bot. Only you can continue threads started through your linked account; other users start their own threads.</p>
   {draft.channels.map(channel=><div key={channel.channelId} className="flex items-center justify-between gap-3"><p><code>{channel.channelId}</code> → {state.bots.find(bot=>bot.id===channel.botId)?.name??channel.botId}</p><button type="button" className="button small" onClick={()=>change({channels:draft.channels.filter(item=>item.channelId!==channel.channelId)})}>Remove</button></div>)}
   <label className="field">Slack channel ID<input value={channelId} placeholder="C0123456789" onChange={event=>setChannelId(event.target.value.trim())}/></label>
   <SelectField label="Channel bot" value={channelBot} onChange={setChannelBot} options={[{value:'',label:'Choose a bot'},...choices.map(bot=>({value:bot.id,label:bot.name}))]}/>
   <button type="button" className="button w-fit" disabled={!/^[CG][A-Z0-9]{1,63}$/.test(channelId)||!choices.some(bot=>bot.id===channelBot)||draft.channels.some(channel=>channel.channelId===channelId)} onClick={()=>{change({channels:[...draft.channels,{channelId,botId:channelBot}]});setChannelId('')}}>Add channel</button>
  </div>
  <p className="text-sm text-muted">Saving changes stops existing Slack conversations from continuing under their old permissions. Start a new Slack thread after saving. Disconnecting stops new requests and replies; actions already sent may have completed.</p>
  </fieldset>
  {stale&&<p role="alert">These settings changed elsewhere. <button type="button" className="button small" onClick={()=>{setSaved(state.preferences);setDraft(state.preferences);save.reset()}}>Load latest settings</button> Loading replaces your unsaved edits.</p>}
  <div className="slack-settings-save">
   {(dirty||save.isPending)&&<button className="button primary w-fit" disabled={save.isPending||stale}>{save.isPending?'Saving…':'Save changes'}</button>}
   <p role="status" aria-live="polite">{save.isPending?'Saving Slack settings…':save.isSuccess&&!dirty?'Slack settings saved.':dirty?'Unsaved changes.':'All changes saved.'}</p>
  </div>
  {save.error&&<p role="alert" className="error">{save.error.message}</p>}
 </form>
}
