import {BotProvider} from './bot-provider'
import {BOT_INSTRUCTIONS_MAX_LENGTH,botInstructionsWarning} from '../../shared/contracts/bot-instructions.ts'
import {ModelFields,useModelSettings,useModelCatalog} from './model-settings'
import type {ModelSelection} from '../../shared/contracts/model-settings.ts'
import {LoadingLabel} from './loading'
import { useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {parseToolCatalogIds,assertAvailableToolSelection} from '../../shared/contracts/tool-catalog.ts'
import { normalizeBotProfile } from '../../shared/contracts/bot-profile.ts'
import {BOT_TEMPLATES} from '../../shared/contracts/bot-templates.ts'
import { usePrivateSession } from './private-session'
import {ApiError,type Bot} from '../lib/api'
import { Avatar, Modal, Icon } from './ui'
import {AvatarComposer} from './avatar-composer'
import {defaultAvatar} from '../../shared/contracts/avatar.ts'
import {LEGACY_CORE_TOOLS} from '../../shared/contracts/tool-capability.ts'

import {BotAccessSettings} from '../features/multiplayer/BotAccessSettings'
import {BotToolSettings} from './bot-tool-settings'
import {AgentPluginPicker} from '../features/agent-plugins/AgentPluginPicker'
import {modelLabel} from '../../shared/contracts/model-options.ts'
import {ChevronLeft,Bot as BotIcon,BrainCircuit,ShieldCheck,Activity,Pencil,Plug,UsersRound,Hand,Zap} from 'lucide-react'
import {BotPermissions} from './bot-permissions'
import {BotAutomations} from './bot-automations'
import './bot-dialog.css'

const sections=[{id:'general',label:'General',icon:BotIcon},{id:'model',label:'AI model',icon:BrainCircuit},{id:'plugins',label:'Plugins',icon:Plug},{id:'tools',label:'Tools & access',icon:ShieldCheck},{id:'permissions',label:'Permissions',icon:Hand},{id:'automations',label:'Automations',icon:Zap},{id:'collaboration',label:'Access & collaboration',icon:UsersRound},{id:'diagnostics',label:'Diagnostics',icon:Activity}] as const
export type SettingsSection=typeof sections[number]['id']

export function BotDialog({bot,onClose,onCreated,appearanceOpen=false,onConnections,initialSection='general'}:{bot?:Bot;onConnections?:()=>void;onClose:()=>void;onCreated?:(id:string)=>void;appearanceOpen?:boolean;initialSection?:SettingsSection}){
 const {scope}=usePrivateSession(),api=scope.json
 const avatarOnly=appearanceOpen&&!!bot
 const [section,setSection]=useState<SettingsSection>(initialSection),[configured,setConfigured]=useState(!!bot)
 const [editAvatar,setEditAvatar]=useState(false),[nameError,setNameError]=useState(false)
 const [templateId,setTemplateId]=useState<string|null>(null)
 const selectedTemplate=BOT_TEMPLATES.find(template=>template.id===templateId)
 const nameInput=useRef<HTMLInputElement>(null),panelId=useId()
 const showNavigation=configured&&!avatarOnly
 // Phones show the section list and one section at a time; opening a specific section skips the list.
 const [view,setView]=useState<'menu'|'section'>(initialSection==='general'?'menu':'section')
 const openSection=(next:SettingsSection)=>{setSection(next);setView('section')}
 // These sections save their own changes; the footer only closes the dialog.
 const savesItself=section==='plugins'||section==='collaboration'||section==='permissions'||section==='automations'
 // Permissions puts its own Save and Discard where the footer's buttons go.
 const [permissionActions,setPermissionActions]=useState<HTMLDivElement|null>(null)
 const ownFooter=section==='permissions'&&!!bot
 const modelSettings=useModelSettings(!avatarOnly),modelCatalog=useModelCatalog(!avatarOnly)
 const [modelSelection,setModelSelection]=useState<ModelSelection|null>(bot?.modelSelection??null)
 const catalog=useQuery({queryKey:['tool-catalog'],queryFn:async()=>parseToolCatalogIds(await api<unknown>('/api/tool-catalog')),enabled:!avatarOnly,staleTime:0})
 const [initialAvatar]=useState(()=>bot?.avatar??defaultAvatar(bot?.id??crypto.randomUUID()))
 const toolRevision=useRef(bot?.toolPolicyRevision)
 const [debugEnabled,setDebugEnabled]=useState(bot?.debugEnabled??false)
 const [avatar,setAvatar]=useState(initialAvatar)
 const [name,setName]=useState(bot?.name??''),[instructions,setInstructions]=useState(bot?.instructions??'')
 const instructionWarning=botInstructionsWarning(instructions)
 const [enabledTools,setEnabledTools]=useState<string[]>(()=>bot?[...(bot.enabledTools??LEGACY_CORE_TOOLS)]:[])
 // Retry an unchanged draft with its original ID; an edited draft is a new request.
 const request=useRef({key:'',id:crypto.randomUUID()}),client=useQueryClient()
 const save=useMutation({mutationFn:async()=>{
   if(!avatarOnly){
     const available=await client.fetchQuery({queryKey:['tool-catalog'],queryFn:async()=>parseToolCatalogIds(await api<unknown>('/api/tool-catalog')),staleTime:0})
     assertAvailableToolSelection(enabledTools,available)
   }
   const profile={...normalizeBotProfile({name,instructions,avatar,...(appearanceOpen&&bot?{}:{enabledTools,debugEnabled,modelSelection})}),...(!appearanceOpen&&bot&&toolRevision.current!==undefined?{expectedToolPolicyRevision:toolRevision.current}:{}),...(!bot&&templateId?{templateId}:{})},key=JSON.stringify(profile)
   if(request.current.key&&request.current.key!==key)request.current.id=crypto.randomUUID()
   request.current.key=key
   return api<Bot>(bot?`/api/bots/${bot.id}/settings`:'/api/bots',{...profile,requestId:request.current.id})
 },onSuccess:async result=>{await client.invalidateQueries({queryKey:['workspace']});scope.assertActive();onCreated?.(result.id);onClose()}})
 return <Modal className={avatarOnly?'':'bot-settings-modal'} title={avatarOnly?`${bot.name}’s avatar`:bot?'Bot settings':'New bot'} subtitle={avatarOnly?'Choose a resting face. Expressions react briefly while your bot works.':undefined} onClose={onClose} leadingAction={showNavigation&&view==='section'&&<button type="button" className="icon-button bot-settings-back" aria-label="Back to all bot settings" onClick={()=>setView('menu')}><ChevronLeft size={20} aria-hidden="true"/></button>}>
 <form className={avatarOnly?'flex flex-col gap-6':'bot-settings-form'} data-view={showNavigation?view:undefined} onSubmit={e=>{
   e.preventDefault()
   if(savesItself)return
   if(!avatarOnly&&!name.trim()){setNameError(true);openSection('general');requestAnimationFrame(()=>nameInput.current?.focus());return}
   save.mutate()
 }}>
 {avatarOnly?<AvatarComposer name={name} value={avatar} onChange={setAvatar} initial={initialAvatar} initialOpen disabled={save.isPending}/>:<div className={`bot-settings-body${showNavigation?'':' bot-settings-simple'}`}>
 {showNavigation&&<nav className="bot-settings-nav" aria-label="Bot settings sections">{sections.map(item=><button key={item.id} type="button" aria-current={section===item.id?'page':undefined} aria-controls={panelId} onClick={()=>openSection(item.id)}><item.icon size={16} strokeWidth={1.75} aria-hidden="true" focusable="false"/><span>{item.label}</span></button>)}</nav>}
 <div id={panelId} className="bot-settings-panel" key={section} role="region" aria-label={sections.find(item=>item.id===section)?.label} tabIndex={0}>
 {section==='general'&&<>
 {!bot&&<fieldset className="bot-template-picker" disabled={save.isPending}>
 <legend>Start from a template <span>(optional)</span></legend>
 <p>Choose a starting point, then edit its name and instructions below.</p>
 <div className="bot-template-grid">{BOT_TEMPLATES.map(template=><button key={template.id} type="button" className="bot-template-option" data-audience={template.audience} aria-pressed={templateId===template.id} autoFocus={template.id===BOT_TEMPLATES[0]?.id} onClick={()=>{setTemplateId(template.id);setName(template.profile.name);setInstructions(template.profile.instructions);setNameError(false)}}><span><span className="bot-template-audience">{template.audience==='company'?'For company use':'Personal'}</span><strong>{template.label}</strong><span className="bot-template-description">{template.description}</span></span></button>)}</div>
 <p className="bot-template-note">Every bot starts private. Selecting another template replaces the name and instructions below.</p>
 {selectedTemplate?.audience==='company'&&<p className="bot-template-sharing"><UsersRound size={15} aria-hidden="true"/><span>After creating this bot, open <strong>Bot settings → Access &amp; collaboration</strong> to invite coworkers or share it with your company.</span></p>}
 </fieldset>}
 <div className="bot-settings-identity"><button type="button" className="bot-settings-avatar" aria-label="Customize avatar" aria-expanded={editAvatar} disabled={save.isPending} onClick={()=>setEditAvatar(!editAvatar)}><Avatar name={name||'New bot'} config={avatar}/><span className="bot-settings-avatar-edit"><Pencil size={12} strokeWidth={1.75} aria-hidden="true" focusable="false"/></span></button><label className="field">Name<input ref={nameInput} value={name} onChange={e=>{setName(e.target.value);setNameError(false)}} maxLength={40} placeholder="e.g. Atlas" autoFocus={!!bot} disabled={save.isPending} aria-required="true" aria-invalid={nameError||undefined}/></label></div>
 {nameError&&<p role="alert" className="error">Give your bot a name.</p>}
 {editAvatar&&<AvatarComposer name={name} value={avatar} onChange={setAvatar} initial={initialAvatar} initialOpen disabled={save.isPending}/>}
 <label className="field bot-settings-instructions"><span>Instructions <span className="text-sm text-muted">(optional)</span></span><textarea value={instructions} onChange={e=>setInstructions(e.target.value)} maxLength={BOT_INSTRUCTIONS_MAX_LENGTH} aria-describedby={instructionWarning?`${panelId}-instructions-warning`:undefined} rows={6} placeholder="Add preferences or context you'd like it to remember." disabled={save.isPending}/>{instructionWarning&&<span id={`${panelId}-instructions-warning`} className="text-sm text-muted" role="status">{instructionWarning}</span>}</label>
 {!bot&&<div className="bot-settings-setup"><p className="text-sm text-muted">{modelSelection?`Custom model · ${modelLabel(modelSelection)}`:`Hub default${modelSettings.data?.effective?` · ${modelLabel(modelSettings.data.effective)}`:''}`}. {enabledTools.length?`${enabledTools.length} optional tools enabled.`:'Optional tools are off.'}</p><button type="button" className="button" onClick={()=>{setConfigured(true);setSection('model')}}><Icon name="settings" size={16}/>Configure model and tools<Icon name="arrow"/></button></div>}
 </>}
 {section==='model'&&<><div className="bot-settings-section-heading"><h3>AI model</h3><p>Applies to new tasks. Existing tasks keep their model settings.</p></div><ModelFields value={modelSelection} onChange={setModelSelection} fallback={modelSettings.data?.effective} disabled={save.isPending} compact/><BotProvider onSelect={setModelSelection}/>{modelSettings.isError&&<p role="alert" className="error">Could not load the hub default. <button type="button" className="button" onClick={()=>void modelSettings.refetch()}>Try again</button></p>}</>}
 {section==='tools'&&<><div className="bot-settings-section-heading"><h3>Tools &amp; access</h3><p>Choose what this bot is allowed to use.</p></div><BotToolSettings enabledTools={enabledTools} onChange={setEnabledTools} available={catalog.data} disabled={save.isPending} sharedModel={modelCatalog.data?.mode==='shared-v1'||['gemini','openrouter'].includes(modelSelection?.provider??modelSettings.data?.effective?.provider??'')}/>{catalog.isPending&&<p role="status" className="text-sm text-muted">Loading available tools…</p>}{catalog.isError&&<p role="alert" className="error">Could not load available tools. <button type="button" className="button" onClick={()=>void catalog.refetch()}>Try again</button></p>}<p className="text-xs text-muted">Chat, shared artifacts, saved notes, reminders and routines are always available.</p><div className="bot-settings-connections"><div><h4><Icon name="plug" size={16}/>App connections</h4><p>Manage connected accounts and their bot access separately.</p></div>{onConnections?<button type="button" className="button" onClick={onConnections}>Manage connections<Icon name="arrow"/></button>:<p className="text-xs text-muted">Available from the hub sidebar after creating your bot.</p>}</div></>}
 {section==='permissions'&&(bot?<BotPermissions bot={bot} actionsSlot={permissionActions}/>:<p className="text-sm text-muted">Create this bot before choosing what it may do without asking.</p>)}
 {section==='automations'&&(bot?<BotAutomations bot={bot}/>:<p className="text-sm text-muted">Create this bot before adding automations.</p>)}
 {section==='plugins'&&(bot?<AgentPluginPicker botId={bot.id} botName={bot.name}/>:<p className="text-sm text-muted">Create this bot before connecting plugins.</p>)}
 {section==='collaboration'&&(bot?<BotAccessSettings botId={bot.id}/>:<p className="text-sm text-muted">Create this bot first. New bots are private and isolated by default.</p>)}
 {section==='diagnostics'&&<><div className="bot-settings-section-heading"><h3>Diagnostics</h3><p>Extra detail to help troubleshoot this bot.</p></div><label className="debug-setting"><input type="checkbox" checked={debugEnabled} onChange={e=>setDebugEnabled(e.target.checked)} disabled={save.isPending}/><span><strong>Debug mode</strong><span>Keep the latest 200 diagnostic events in Activity: operation stages, timing and model error codes. No chat content, screenshots or credentials.</span></span></label></>}
 </div></div>}
 <footer className={avatarOnly?'':`bot-settings-footer${savesItself&&!ownFooter?' bot-settings-footer-close':''}`}>
 {save.error&&<p role="alert" className="error">{save.error instanceof ApiError&&save.error.status===409?'These settings changed while you were editing. Close and reopen settings to review the latest tool access.':save.error.message}</p>}
 {!avatarOnly&&catalog.isError&&section!=='tools'&&<p role="alert" className="error">Could not load available tools. <button type="button" className="button" onClick={()=>void catalog.refetch()}>Try again</button></p>}
 {ownFooter?<div ref={setPermissionActions}/>:savesItself&&!avatarOnly?<div className="flex items-center justify-between gap-3"><p className="text-xs text-muted">{section==='collaboration'?'Save access changes above. Invitations and membership changes are saved immediately.':section==='permissions'?'Permission changes apply once you save them.':section==='automations'?'Trigger changes are saved immediately.':'Plugin access changes are saved immediately.'}</p><button type="button" className="button" onClick={onClose}>Close</button></div>:<div className="flex justify-end gap-3"><button type="button" className="button" onClick={onClose}>Cancel</button><button className="button primary" disabled={save.isPending||(!avatarOnly&&!catalog.data)}>{save.isPending?<LoadingLabel>Saving…</LoadingLabel>:<>{avatarOnly?'Save avatar':bot?'Save changes':'Create bot'}<Icon name="arrow"/></>}</button></div>}
 </footer></form></Modal>
}
