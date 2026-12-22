import {consentUrl} from '../../lib/auth'
import {SlackSettingsPanel,useSlackSettings} from '../../components/slack-settings'
import {slackSignInFailure,type SlackSignInFailure} from '../../../shared/contracts/slack'
import {connectionDisplayName, notionConnectionCopy} from './connection-copy'
import {BotAppAccess} from './BotAppAccess'
import {GitHubConnection} from './GitHubConnection'
import {FigmaSetup} from './FigmaSetup'
import {Button, Status, Notice, useAction} from './ConnectionControls'
import {SelectField} from '../../components/select-field'
import {LoadingLabel} from '../../components/loading'
import {usePrivateSession} from '../../components/private-session'
import {Icon} from '../../components/icons'
import { ChevronLeft, RefreshCw } from 'lucide-react'
import {ChoiceGroup} from '../../components/settings-list'
import { AppIcon } from './AppIcon'
import {connectionReturn} from '../../../shared/contracts/connection-return'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createConnectionRequest, displayEndpoint, validHttpsEndpoint } from './api'
import { ConnectionActionError } from './contracts'
import type { AuthProfile, ConnectionBot, CreateConnectionInput, ConnectionDefinition, ConnectionPlugin, ConnectionsActions, ConnectionsPanelProps, ConnectionsSnapshot, ConnectionsViewProps, WorkspaceConnection } from './contracts'
import './connections.css'

const EMPTY: ConnectionsSnapshot = { plugins: [], connections: [] }
const STATUS_HELP = {
  not_connected: 'Connect your account, then choose bot access.',
  connecting: 'Complete consent in your browser, then refresh the connection status.',
  connected: 'Choose which bots can use this app.',
  reconnect_required: 'Your session expired. Reconnect to resume access.',
  unsupported_auth: 'This authentication method is unsupported. Choose a supported connection type.',
  error: 'The connection needs attention. Check its status before attempting another connection.',
}

/** Managed integration: metadata-only reads, explicit POST actions, no retrying mutations. */
export function ConnectionsPanel({ bots, onClose, onAuthRequired, setupTarget, embedded }: ConnectionsPanelProps) {
  const {scope}=usePrivateSession()
  const slack=useSlackSettings()
  const connectionRequest=useMemo(()=>createConnectionRequest(scope),[scope])
  const [data, setData] = useState<ConnectionsSnapshot>(EMPTY)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const mounted = useRef(true)
  const readSequence = useRef(0)
  const authHandler = useRef(onAuthRequired)
  authHandler.current = onAuthRequired
  const refresh = useCallback(async () => {
    const sequence = ++readSequence.current
    try {
      const next = await connectionRequest<ConnectionsSnapshot>('/connections')
      if (mounted.current && sequence === readSequence.current) { setData(next); setLoadError('') }
    } catch (error) {
      if (mounted.current && sequence === readSequence.current) setLoadError(error instanceof Error ? error.message : 'Could not load connections.')
      if (error instanceof ConnectionActionError && error.code === 'auth_required') authHandler.current?.()
    } finally { if (mounted.current && sequence === readSequence.current) setLoading(false) }
  }, [connectionRequest])
  useEffect(() => {
    mounted.current = true
    void refresh()
    const interval = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh() }, 15000)
    return () => { mounted.current = false; ++readSequence.current; window.clearInterval(interval) }
  }, [refresh,scope,connectionRequest])
  const actions = useMemo<ConnectionsActions>(() => {
    const mutate = async <T,>(path: string, body: unknown) => {
      try { const result = await connectionRequest<T>(path, body); await refresh(); scope.assertActive(); return result } catch (error) {
        if (error instanceof ConnectionActionError && error.code === 'auth_required') authHandler.current?.()
        throw error
      }
    }
    const path = (id: string) => `/connections/${encodeURIComponent(id)}`
    return {
      refresh,
      saveGithubAccess:async(id,input)=>{await mutate(`${path(id)}/github-access`,input)},
      repositories:id=>connectionRequest(`${path(id)}/repositories`),
      saveRepositories:async(id,repositoryIds)=>{await mutate(`${path(id)}/repositories`,{repositoryIds})},
      install: async pluginId => { await mutate('/plugins/install', { pluginId }) },
      create: input => mutate<WorkspaceConnection>('/connections', input),
      connect: async (id, input) => {
        const result = await mutate<{authorizationUrl?:string}>(`${path(id)}/connect`, input)
        if (result.authorizationUrl) {
          window.location.assign(consentUrl(result.authorizationUrl))
        }
      },
      check: async id => { await mutate(`${path(id)}/check`, {}) },
      disconnect: async id => { await mutate(`${path(id)}/disconnect`, {}) },
      saveGrant: async (id, grant) => { await mutate(`${path(id)}/grants`, grant) },
    }
  }, [refresh,scope,connectionRequest])
  return <ConnectionsView slack={{linked:!!slack.data?.linked,configured:!!slack.data?.configured,loading:slack.isPending,error:slack.isError}} setupTarget={setupTarget} bots={bots} data={data} loading={loading} loadError={loadError} actions={actions} onClose={onClose} embedded={embedded} />
}

/** Native modal traps focus, handles Escape, and restores focus to the opener. */
export function ConnectionsDialog(props: ConnectionsPanelProps & { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => { const dialog = ref.current; dialog?.showModal(); return () => dialog?.close() }, [])
  return <dialog className="cn-dialog" aria-labelledby={titleId} ref={ref} onCancel={event => { event.preventDefault(); props.onClose?.() }}>
    <span id={titleId} className="cn-sr-only">Hub connections</span><ConnectionsPanel {...props} />
  </dialog>
}

const COMING_SOON = ['Notion', 'Google Workspace', 'Linear', 'Figma', 'Slack', 'GitHub', 'Microsoft 365', 'Jira', 'Confluence', 'Dropbox', 'Salesforce', 'Asana', 'Trello', 'Airtable'].map(name=>({name,detail:name==='Google Workspace'?'Gmail, Drive, Docs, Sheets & Calendar':''}))
const PLANNED_PROVIDERS = new Set(['sanity', 'notion', 'google', 'google-workspace', 'linear', 'figma', 'slack', 'github', 'microsoft', 'microsoft-365', 'jira', 'confluence', 'dropbox', 'salesforce', 'asana', 'trello', 'airtable'])

function providerReady(plugin:ConnectionPlugin){return plugin.availability==='available'||(!plugin.availability&&!PLANNED_PROVIDERS.has(plugin.id))}
function definitionReady(plugin:ConnectionPlugin,definition:ConnectionDefinition){return definition.availability==='available'||(!definition.availability&&!PLANNED_PROVIDERS.has(plugin.id))}
const providerId=(name:string)=>name.toLowerCase().replaceAll(' ','-')

type Selection = { kind: 'connection' | 'plugin'; id: string } | { kind: 'custom' | 'slack' }
const APP_SUMMARY:Record<string,string>={render:'Services, deploys & logs',sanity:'Content & schemas',linear:'Issues & projects',notion:'Pages & databases','google-workspace':'Mail, files & calendar',google:'Mail, files & calendar',slack:'Channels & messages',github:'Code & pull requests',figma:'Designs & files'}
export function ConnectionsView({ bots, data, actions, loading, loadError, onClose, setupTarget, slack, embedded=false }: ConnectionsViewProps) {
  const [query,setQuery]=useState(''),[filter,setFilter]=useState<'all'|'connected'>('all'),[selection,setSelection]=useState<Selection|null>(null)
  const [pending,setPending]=useState(''),[connectError,setConnectError]=useState<ConnectionActionError|null>(null)
  const [slackFailure,setSlackFailure]=useState<SlackSignInFailure|null>(null)
  // Returning from Sign in with Slack: open the Slack detail and show any failure once.
  useEffect(()=>{
    const params=new URLSearchParams(window.location.search),outcome=params.get('slack')
    if(outcome!=='linked'&&outcome!=='failed')return
    setSelection({kind:'slack'})
    setSlackFailure(outcome==='failed'?slackSignInFailure(params.get('slack_failure')):null)
    const url=new URL(window.location.href)
    for(const key of ['slack','slack_failure'])url.searchParams.delete(key)
    window.history.replaceState(null,'',url.pathname+url.search+url.hash)
  },[])
  const action=useAction(),refreshAction=useAction(),headingId=useId()
  const supportedPlugins=data.plugins.filter(providerReady)
  const supportedConnections=data.connections.filter(item=>item.status==='connected'||supportedPlugins.some(plugin=>plugin.id===item.pluginId)||!PLANNED_PROVIDERS.has(item.pluginId))
  const matches=(name:string)=>name.toLocaleLowerCase().includes(query.toLocaleLowerCase().trim())
  const connections=supportedConnections.filter(item=>(!slack||item.pluginId!=='slack')&&matches(connectionDisplayName(item))&&(filter!=='connected'||item.status==='connected'))
  const availablePlugins=supportedPlugins.map(plugin=>({...plugin,connections:plugin.connections.filter(definition=>definition.id!=='figma-codex'&&definitionReady(plugin,definition)&&!supportedConnections.some(connection=>connection.pluginId===plugin.id&&connection.endpoint===definition.endpoint))})).filter(plugin=>plugin.connections.length>0)
  const plugins=availablePlugins.filter(item=>item.id!=='custom-mcp'&&(!slack||item.id!=='slack')&&filter==='all').flatMap(plugin=>plugin.id==='notion'?plugin.connections.map(definition=>({...plugin,name:notionConnectionCopy(definition.authProfiles[0]).name,description:notionConnectionCopy(definition.authProfiles[0]).description,connections:[definition]})):plugin.id==='github'?[{...plugin,name:'GitHub: your account'}]:[plugin]).filter(plugin=>matches(plugin.name))
  const needsSetup=filter==='connected'?[]:data.plugins.filter(plugin=>plugin.availability==='setup_required'&&(!slack||plugin.id!=='slack')&&matches(plugin.name))
  const unavailable=[...data.plugins.filter(plugin=>!providerReady(plugin)&&plugin.availability!=='setup_required').map(plugin=>({name:plugin.name})),...COMING_SOON.filter(item=>!data.plugins.some(plugin=>plugin.id===providerId(item.name)||providerId(plugin.name)===providerId(item.name)))]
  const comingSoon=filter==='connected'?[]:unavailable.filter(item=>(!slack||providerId(item.name)!=='slack')&&matches(item.name))
  const customPlugin=data.plugins.find(item=>item.id==='custom-mcp')
  const selectedConnection=selection?.kind==='connection'?supportedConnections.find(item=>item.id===selection.id):undefined
  const selectedPlugin=selection?.kind==='plugin'?availablePlugins.find(item=>item.id===selection.id)??needsSetup.find(item=>item.id===selection.id&&item.id==='figma'):selection?.kind==='custom'?customPlugin:undefined
  const showingDetail=!!selectedConnection||!!selectedPlugin||selection?.kind==='slack'
  const slackSearchConnections=supportedConnections.filter(item=>item.pluginId==='slack')
  const slackSearchPlugin=availablePlugins.find(item=>item.id==='slack')
  const showSlack=!!slack&&matches('Slack')&&(filter==='all'||slack.linked||slackSearchConnections.some(item=>item.status==='connected'))
  const setupHandled=useRef(false)
  useEffect(()=>{
    if(loading||setupHandled.current||!setupTarget)return
    setupHandled.current=true
    const connection=data.connections.find(item=>setupTarget.connectionId?item.id===setupTarget.connectionId:item.pluginId===setupTarget.pluginId&&item.definitionId===setupTarget.definitionId)
    setSelection(connection?{kind:'connection',id:connection.id}:{kind:'plugin',id:setupTarget.pluginId})
  },[loading,data,setupTarget])
  const returnHandled=useRef(false)
  useEffect(()=>{
    if(loading||returnHandled.current||!data.connections.length)return
    const params=new URLSearchParams(window.location.search)
    if(!params.has('connection')&&!params.has('setup_action'))return
    const returned=connectionReturn(params,data.connections)
    if(!returned)return
    returnHandled.current=true
    setSelection(returned.connectionId?{kind:'connection',id:returned.connectionId}:null)
    setConnectError(returned.error?new ConnectionActionError(returned.error):null)
    const url=new URL(window.location.href)
    for(const key of ['connection','connection_id','connection_failure','setup_action','installation_id'])url.searchParams.delete(key)
    window.history.replaceState(null,'',url.pathname+url.search+url.hash)
  },[data.connections,loading])
  const uncertain=action.error?.code==='unconfirmed'
  async function begin(plugin:ConnectionPlugin,input?:CreateConnectionInput,existing?:WorkspaceConnection){
    const definition=plugin.connections.find(item=>definitionReady(plugin,item))
    if(!existing&&!input&&(!definition||plugin.connections.filter(item=>definitionReady(plugin,item)).length!==1||definition.authProfiles.filter(p=>p==='oauth'||p==='none'||p==='api-key').length!==1)){setSelection({kind:'plugin',id:plugin.id});return}
    await action.run('Connecting',async()=>{
      setPending(plugin.id);setConnectError(null)
      let connection=existing
      try{
        if(!connection){
          if(!plugin.installed)await actions.install(plugin.id)
          connection=await actions.create(input??{pluginId:plugin.id,definitionId:definition!.id,authProfile:definition!.authProfiles.find(p=>p==='oauth'||p==='none'||p==='api-key') as AuthProfile,trusted:true})
        }
        if(connection.authProfile!=='api-key')await actions.connect(connection.id,{})
        setSelection({kind:'connection',id:connection.id})
      }catch(error){
        if(connection){setSelection({kind:'connection',id:connection.id});setConnectError(error instanceof ConnectionActionError?error:new ConnectionActionError('Could not confirm the connection. Refresh its status before trying again.','unconfirmed'))}
        throw error
      }finally{setPending('')}
    })
  }
  function back(){setSelection(null);setConnectError(null);if(!uncertain)action.clear()}
  const refreshButton=<button type="button" className="cn-icon-button" title="Refresh status" aria-label="Refresh status" disabled={!!action.busy||!!refreshAction.busy||loading} onClick={()=>void refreshAction.run('Refreshing',actions.refresh).then(ok=>{if(ok){action.clear();setConnectError(null)}})}><RefreshCw size={16} aria-hidden="true" className={refreshAction.busy||loading?'cn-spinning':undefined}/></button>
  const allCount=data.plugins.filter(p=>p.id!=='custom-mcp').length+COMING_SOON.filter(i=>!data.plugins.some(p=>p.id===providerId(i.name)||providerId(p.name)===providerId(i.name))).length
  const connectedCount=supportedConnections.filter(c=>c.status==='connected').length+(slack?.linked?1:0)
  const manage=(connection:WorkspaceConnection)=>{setConnectError(null);setSelection({kind:'connection',id:connection.id})}
  return <section className={`cn-panel${embedded?' cn-embedded':''}${showingDetail?' cn-detail-open':''}`} aria-labelledby={embedded?undefined:headingId} aria-label={embedded?'Connections':undefined}>
    {!embedded&&<header className="cn-header"><div><h2 id={headingId}>Connections</h2><p>Bring your apps into the conversation.</p></div><div className="cn-header-actions">{refreshButton}{onClose&&<button type="button" className="cn-icon-button" aria-label="Close connections" onClick={onClose}><Icon name="close" size={18}/></button>}</div></header>}
    {(loadError||refreshAction.error||((!showingDetail||selection?.kind==='slack'||selectedConnection?.definitionId==='github-app')&&connectError)||((!showingDetail||selection?.kind==='slack')&&action.error))&&<div className="cn-load-error"><Notice error>{loadError||refreshAction.error?.message||connectError?.message||action.error?.message}</Notice></div>}
    {showingDetail?<div className="cn-detail"><button type="button" className="cn-back" onClick={back} disabled={!!action.busy}><ChevronLeft size={15}/>All connections</button>{selection?.kind==='slack'?<><div className="cn-detail-heading"><AppIcon pluginId="slack" large/><div><h3>Slack</h3></div></div><SlackSettingsPanel signInFailure={slackFailure}/><section className="cn-section cn-rule"><h4>Search Slack from your bots</h4><p className="cn-help">Connect Slack search separately to let bots read channels and messages using your Slack permissions.</p><div className="cn-list">{slackSearchConnections.map(connection=><AppRow key={connection.id} pluginId="slack" title={connectionDisplayName(connection)} meta={<Status connection={connection}/>}><Button onClick={()=>manage(connection)}>Manage</Button></AppRow>)}{slackSearchPlugin&&<AppRow pluginId="slack" title="Slack search" meta="Channels & messages"><Button disabled={!!action.busy||uncertain} onClick={()=>void begin(slackSearchPlugin)}>Connect</Button></AppRow>}</div>{!slackSearchPlugin&&!slackSearchConnections.length&&<p className="cn-help">Slack search needs administrator setup.</p>}</section></>:selectedConnection?selectedConnection.definitionId==='github-app'?<GitHubConnection key={selectedConnection.id} connection={selectedConnection} bots={bots} actions={actions}/>:<ConnectionDetail key={selectedConnection.id} connection={selectedConnection} bots={bots} actions={actions} initialError={connectError}/>:selectedPlugin&&(selectedPlugin.id==='figma'&&!providerReady(selectedPlugin)?<FigmaSetup statusMessage={selectedPlugin.statusMessage}/>:<ConnectionSetup initialDefinitionId={setupTarget?.definitionId} plugin={selectedPlugin} custom={selection?.kind==='custom'} busy={!!action.busy} error={action.error} onConnect={input=>begin(selectedPlugin,input)}/>)}</div>:<>
      <div className="cn-toolbar"><label className="cn-search"><Icon name="search" size={15}/><input type="search" placeholder="Find an app…" aria-label="Search connections" value={query} onChange={event=>setQuery(event.target.value)}/></label><ChoiceGroup label="Filter connections" value={filter} onChange={setFilter} options={[{value:'all',label:`All ${allCount}`},{value:'connected',label:`Connected ${connectedCount}`}]}/>{embedded&&refreshButton}</div>
      <div className="cn-catalog" aria-label="Available apps and hub connections"><div className="cn-list" aria-busy={loading}>
        {loading&&<p className="cn-empty" role="status"><LoadingLabel>Loading apps…</LoadingLabel></p>}
        {!loading&&!showSlack&&!connections.length&&!plugins.length&&!comingSoon.length&&!needsSetup.length&&<p className="cn-empty">{query?'No matching apps.':filter==='connected'?'No connected apps yet.':'No apps available yet.'}</p>}
        {(showSlack||!!connections.length)&&<h3 className="cn-list-label">Your connections</h3>}
        {showSlack&&<AppRow pluginId="slack" title="Slack" meta={slack.loading?'Checking connection…':slack.error?'Connection status unavailable':slack.linked?'Connected · Talk to your bots in Slack':slack.configured?'Talk to your bots in Slack':'Needs administrator setup'}><Button aria-label="Manage Slack" onClick={()=>setSelection({kind:'slack'})}>{slack.linked?'Manage':'Set up'}</Button></AppRow>}
        {connections.map(connection=>{
          const plugin=supportedPlugins.find(p=>p.id===connection.pluginId)
          const needsConnect=['not_connected','reconnect_required'].includes(connection.status)&&!!plugin
          return <AppRow key={connection.id} pluginId={connection.pluginId} title={connectionDisplayName(connection)} meta={<><Status connection={connection}/>{connection.pluginId==='notion'&&<span>{notionConnectionCopy(connection.authProfile).description}</span>}{connection.pluginId==='github'&&<span>Selected repositories</span>}</>}>
            {needsConnect&&plugin?<Button disabled={!!action.busy||uncertain} aria-label={`Connect ${connectionDisplayName(connection)}`} onClick={()=>void begin(plugin,undefined,connection)}>{pending===connection.pluginId?<LoadingLabel>Connecting…</LoadingLabel>:connection.status==='reconnect_required'?'Reconnect':'Connect'}</Button>:<Button disabled={!!action.busy} aria-label={`Manage ${connectionDisplayName(connection)}`} onClick={()=>manage(connection)}>Manage</Button>}
          </AppRow>})}
        {(!!plugins.length||(!!customPlugin&&filter==='all'&&matches('Custom MCP server')))&&<h3 className="cn-list-label">Available to connect</h3>}
        {plugins.map(plugin=><AppRow key={`${plugin.id}:${plugin.connections.map(definition=>definition.id).join(',')}`} pluginId={plugin.id} title={plugin.name} meta={plugin.id==='notion'?plugin.description:plugin.id==='github'?'Your GitHub permissions, limited to selected repositories':APP_SUMMARY[plugin.id]||'Connect your account'}><Button disabled={!!action.busy||uncertain} aria-label={`Connect ${plugin.name}`} onClick={()=>void begin(plugin)}>{pending===plugin.id?<LoadingLabel>Connecting…</LoadingLabel>:plugin.id==='notion'?notionConnectionCopy(plugin.connections[0].authProfiles[0]).action:'Connect'}</Button></AppRow>)}
        {customPlugin&&filter==='all'&&matches('Custom MCP server')&&<AppRow pluginId="custom-mcp" title="Custom MCP server" meta="Any MCP server over HTTPS"><Button disabled={!!action.busy} onClick={()=>setSelection({kind:'custom'})}>Add</Button></AppRow>}
        {!!needsSetup.length&&<h3 className="cn-list-label">Needs administrator setup</h3>}
        {needsSetup.map(plugin=><AppRow key={plugin.id} pluginId={plugin.id} title={plugin.name} meta={plugin.statusMessage||'Configure this provider on the app server before connecting an account.'}>{plugin.id==='figma'&&<Button onClick={()=>setSelection({kind:'plugin',id:plugin.id})}>View setup</Button>}</AppRow>)}
        {!!comingSoon.length&&<section className="cn-coming-soon" aria-label="Coming soon"><h3 className="cn-list-label">Coming soon</h3><p>{comingSoon.map(item=>item.name).join(' · ')}</p></section>}
      </div></div>
    </>}
  </section>
}

function AppRow({pluginId,title,meta,children}:{pluginId:string;title:ReactNode;meta?:ReactNode;children?:ReactNode}){
  return <div className="cn-app-row"><AppIcon pluginId={pluginId}/><span className="cn-list-copy"><span>{title}</span>{meta&&<small className="cn-row-meta">{meta}</small>}</span>{children}</div>
}
function ConnectionSetup({plugin,custom,busy,error,onConnect,initialDefinitionId}:{initialDefinitionId?:string;plugin:ConnectionPlugin;custom:boolean;busy:boolean;error:ConnectionActionError|null;onConnect:(input:CreateConnectionInput)=>Promise<void>}){
 const definitions=plugin.connections.filter(item=>definitionReady(plugin,item))
 const [definitionId,setDefinitionId]=useState(initialDefinitionId&&definitions.some(item=>item.id===initialDefinitionId)?initialDefinitionId:definitions[0]?.id||''),[profile,setProfile]=useState<AuthProfile>('oauth'),[endpoint,setEndpoint]=useState(''),[name,setName]=useState(''),[trusted,setTrusted]=useState(false)
 const definition=definitions.find(item=>item.id===definitionId),profiles=(definition?.authProfiles||[]).filter((p):p is AuthProfile=>p==='oauth'||p==='none'||p==='api-key'),authProfile=profiles.includes(profile)?profile:profiles[0]
 return <form className="cn-stack" onSubmit={event=>{event.preventDefault();if(!definition||!authProfile||!trusted||busy)return;void onConnect({pluginId:plugin.id,definitionId:definition.id,authProfile,trusted:true,...(custom?{endpoint:endpoint.trim(),...(name.trim()?{name:name.trim()}:{})}:{})})}}>
   <div className="cn-detail-heading"><AppIcon pluginId={plugin.id}/><h3>{custom?'Custom MCP server':plugin.name}</h3></div>
   {custom&&<><label className="cn-field">Server URL<input type="url" required value={endpoint} placeholder="https://example.com/mcp" disabled={busy} onChange={event=>{setEndpoint(event.target.value);setTrusted(false)}}/></label><details className="cn-disclosure"><summary>Optional name<Icon name="chevron" size={14}/></summary><label className="cn-field">Name<input maxLength={120} value={name} disabled={busy} onChange={e=>setName(e.target.value)}/></label></details></>}
   {definitions.length>1&&<SelectField label="Connection type" value={definitionId} options={definitions.map(d=>({value:d.id,label:d.name}))} onChange={setDefinitionId} disabled={busy}/>}
   {plugin.id==='notion'&&authProfile&&<p className="cn-copy">{notionConnectionCopy(authProfile).help}</p>}
   {profiles.length>1&&<SelectField label="Authentication" value={authProfile} options={profiles.map(value=>({value,label:value==='oauth'?'Sign in with your account':value==='api-key'?'API token':'No authentication',description:value==='oauth'?'Continue in your browser':value==='api-key'?'Enter securely after creating the connection':'For public servers'}))} onChange={value=>setProfile(value as AuthProfile)} disabled={busy}/>}
   {!profiles.length?<Notice>This connection is not available yet.</Notice>:<><label className="cn-checkbox"><input type="checkbox" checked={trusted} disabled={busy} onChange={e=>setTrusted(e.target.checked)}/><span>I trust this {custom?'server':'service'} and allow a connection check.</span></label><div className="cn-actions"><Button type="submit" primary disabled={!trusted||busy||error?.code==='unconfirmed'||!!custom&&!validHttpsEndpoint(endpoint)}>{busy?<LoadingLabel>Connecting…</LoadingLabel>:'Continue'}</Button></div></>}
   {error&&<Notice error>{error.message}</Notice>}
 </form>
}

function ConnectionDetail({ connection, bots, actions, initialError }: { connection: WorkspaceConnection; bots: ConnectionBot[]; actions: ConnectionsActions; initialError?:ConnectionActionError|null }) {
  const action = useAction()
  const [clientId, setClientId] = useState('')
  const [apiKey, setApiKey] = useState('')
  const usesApiKey = connection.authProfile === 'api-key'
  const usesNotionToken = usesApiKey && connection.pluginId === 'notion'
  const [trustedOrigin, setTrustedOrigin] = useState('')
  const [disconnectConfirm, setDisconnectConfirm] = useState(false)
  const [dismissedInitial,setDismissedInitial]=useState(false)
  const savedError=connection.status==='error'&&connection.statusMessage?new ConnectionActionError(connection.statusMessage):null
  const connectionError=action.error||(!dismissedInitial?(savedError||initialError):null)
  const origin = connectionError?.code === 'trust_required' ? connectionError.authorizationOrigin : undefined
  const canConnect = ['not_connected', 'reconnect_required', 'error'].includes(connection.status)
  const connect = () => {setDismissedInitial(true);const enteredKey=apiKey;setApiKey('');return action.run(usesApiKey?'Connecting':'Opening consent', () => actions.connect(connection.id, { ...(usesApiKey?{apiKey:enteredKey}:{}), ...(connection.clientRegistration!=='managed'&&clientId.trim() ? { clientId: clientId.trim() } : {}), ...(origin && trustedOrigin === origin ? { trustedAuthorizationOrigins: [origin] } : {}) }), connection.authProfile === 'oauth' ? 'Continue in the provider consent screen, then refresh this connection.' : 'Connection activated.')}
  const helpText=connectionError?'':usesNotionToken&&canConnect?notionConnectionCopy(connection.authProfile).help:connection.status==='connected'?'':STATUS_HELP[connection.status]||'Refresh to check this connection.'
  return <div className="cn-stack">
    <div className="cn-detail-heading"><AppIcon pluginId={connection.pluginId} large/><div><h3>{connectionDisplayName(connection)}</h3><Status connection={connection} /></div>
      <div className="cn-heading-actions">
        {connection.status === 'connecting' && <Button disabled={!!action.busy} onClick={() => void action.run('Refreshing', actions.refresh)}>{action.busy==='Refreshing'?<LoadingLabel>Refreshing…</LoadingLabel>:'Refresh status'}</Button>}
        {connection.status === 'connected' && <Button disabled={!!action.busy} onClick={() => void action.run('Checking connection', () => actions.check(connection.id), 'Read-only connection check completed. Tools are up to date.')}>{action.busy === 'Checking connection' ? <LoadingLabel>Checking…</LoadingLabel> : 'Check connection'}</Button>}
      </div>
    </div>
    {helpText&&<p className="cn-copy">{helpText}</p>}
    {canConnect && connection.pluginId==='custom-mcp' && connection.authProfile === 'oauth' && connection.clientRegistration !== 'managed' && <details className="cn-registration cn-disclosure"><summary>Client registration<Icon name="chevron" size={14}/></summary><p className="cn-copy">Enter a public client ID only if your provider requires registration. No secrets or tokens.</p><label className="cn-field">OAuth client ID <span className="cn-optional">If required</span><input value={clientId} autoComplete="off" onChange={event => setClientId(event.target.value)} disabled={!!action.busy} /></label></details>}
    {canConnect && usesApiKey && <div className="cn-stack"><label className="cn-field">{usesNotionToken ? 'Notion integration API token' : 'Render API key'}<input type="password" autoComplete="off" spellCheck={false} maxLength={4096} value={apiKey} onChange={event=>setApiKey(event.target.value)} disabled={!!action.busy}/></label><p className="cn-help">{usesNotionToken ? <>An administrator creates this token in Notion and shares the team’s pages with the integration. The token is saved securely for ongoing access. Every bot granted this connection can access those shared pages.</> : <>Use a key from your <a href="https://dashboard.render.com/u/settings#api-keys" target="_blank" rel="noreferrer">Render account settings</a>. It stays in server memory until you sign out, your session expires, or the app restarts. Choose bot access after connecting.</>}</p></div>}
    {origin && <div className="cn-note cn-stack"><p>The server uses a separate authorization origin. Review it before continuing:</p><code className="cn-endpoint">{origin}</code><label className="cn-checkbox"><input type="checkbox" checked={trustedOrigin === origin} onChange={event => setTrustedOrigin(event.target.checked ? origin : '')} disabled={!!action.busy} /><span>I trust this authorization origin for {connection.name}.</span></label></div>}
    {canConnect && <div className="cn-actions"><Button primary disabled={!!action.busy || (usesApiKey&&!apiKey) || connectionError?.code==='unconfirmed' || !!origin && trustedOrigin !== origin} onClick={() => void connect()}>{(action.busy === 'Opening consent'||action.busy === 'Connecting') ? <LoadingLabel>{action.busy}…</LoadingLabel> : origin ? 'Continue to consent' : connection.status === 'reconnect_required' ? 'Reconnect' : connection.authProfile === 'oauth' ? 'Connect account' : usesNotionToken ? 'Save and connect' : usesApiKey ? 'Connect with API key' : 'Activate connection'}</Button></div>}
    {connectionError && <Notice error>{connectionError.message}</Notice>}{action.notice && <Notice>{action.notice}</Notice>}
    <section className="cn-section cn-rule" aria-label="Bot access"><div className="cn-section-heading"><h4>Bot access</h4><span className="cn-help">Changes save automatically</span></div>
      {!connection.tools.length&&<p className="cn-help">{connection.status==='connected'?'Check the connection to discover its tools before enabling access.':'Connect and check this app before enabling access.'}</p>}
      {!bots.length && <p className="cn-empty">Create a bot before granting access.</p>}
      <div>{bots.map(bot => <BotAppAccess key={bot.id} bot={bot} connection={connection} save={grant => actions.saveGrant(connection.id, grant)} />)}</div>
    </section>
    <details className="cn-disclosure cn-permissions"><summary><span>Connection details</span><Icon name="chevron" size={14}/></summary><div className="cn-section"><code className="cn-endpoint">{displayEndpoint(connection.endpoint)}</code><p className="cn-copy">{usesNotionToken ? 'Notion controls which pages this integration can access. Bot grants control tools, not separate page boundaries. Use separate integrations when bots need different content access.' : usesApiKey ? 'Your Render API key sets account permissions. Only bots with access enabled can use this app.' : connection.authProfile === 'oauth' ? 'Review account permissions during provider consent. Only bots with access enabled can use this app.' : 'This server uses no account credentials. Only bots with access enabled can use this app.'}</p>
      {connection.tools.length ? <div className="cn-tool-summary">{connection.tools.map(tool => <span key={tool.name} className="cn-tool-chip">{tool.name}<span>{tool.effect === 'write' ? 'Write' : 'Read'}</span></span>)}</div> : <p className="cn-copy">{connection.status === 'connected' ? 'Check the connection to discover tools.' : 'Connect and run a read-only check to discover tools.'}</p>}
      <p className="cn-help">{connection.unattended ? 'Saved securely and restored after app restarts. Routines still need explicit grants and an execution policy.' : 'Temporary credentials may expire or be lost on restart. Dependent routines cannot rely on continuous access.'}</p>
      {connection.status !== 'not_connected' && (disconnectConfirm ? <div className="cn-note cn-stack"><p>Disconnect {connection.name}? Bots will lose access to this connection. Review bot access before using it again.</p><div className="cn-actions"><Button disabled={!!action.busy} onClick={() => { setDisconnectConfirm(false); action.clear() }}>Cancel</Button><Button primary disabled={!!action.busy} onClick={() => void action.run('Disconnecting', () => actions.disconnect(connection.id), 'Connection disconnected.').then(success => { if (success) setDisconnectConfirm(false) })}>{action.busy === 'Disconnecting' ? <LoadingLabel>{action.busy}…</LoadingLabel> : 'Disconnect'}</Button></div></div> : <div className="cn-actions"><Button disabled={!!action.busy} onClick={() => setDisconnectConfirm(true)}>Disconnect…</Button></div>)}
    </div></details>
  </div>
}
