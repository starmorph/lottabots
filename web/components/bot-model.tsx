import {modelLabel,INTENSITY_LABELS} from '../../shared/contracts/model-options.ts'
import {ChevronRight} from 'lucide-react'
import type {Bot} from '../lib/api'
import {useModelCatalog} from './model-settings'
import {botModelDisplay} from '../lib/bot-model'
import {ProviderLogo,PROVIDER_LABELS} from './provider-logo'
import './bot-model.css'

export function BotModel({bot,onSettings}:{bot:Bot;onSettings:()=>void}){
 const {configured,running,differs:selectionDiffers,inherited,runningProfile}=botModelDisplay(bot)
 const catalog=useModelCatalog()
 const configuredProfile=catalog.data?.models.find(m=>m.provider===configured?.provider&&m.model===configured?.model&&m.intensity===configured?.intensity)?.profile
 const profileDiffers=!!running&&!!catalog.data&&runningProfile?.qualificationId!==configuredProfile?.qualificationId
 const differs=selectionDiffers||profileDiffers
 const shown=running??configured
 const profile=running?runningProfile:configuredProfile
 return <button type="button" className="bot-model" onClick={onSettings} aria-label={`Model settings for ${bot.name}`} disabled={!!bot.deletingAt}>
  <span className="bot-model-main">
   {shown&&<ProviderLogo provider={shown.provider}/>}
   <span className="bot-model-copy">
    <span className="bot-model-id">{shown?<><span className="sr-only">{PROVIDER_LABELS[shown.provider]} </span>{modelLabel(shown)}</>:'Model unavailable'}</span>
    <span className="bot-model-source bot-model-origin" title={inherited?'Hub default':undefined}>{differs||(!configured&&running)?'Current task':configured?(inherited?'Default':'Override'):'New-task model unavailable'}</span>
    {shown?.intensity?<span className="bot-model-source">{INTENSITY_LABELS[shown.intensity]} intensity</span>:null}
   </span>
   <ChevronRight size={14} aria-hidden="true"/>
  </span>
  {profile?<span className="bot-model-source">Shared coding runner{profile.upstream?` · Route: ${profile.upstream}`:''}</span>:running?<span className="bot-model-source">{running.provider==='openai'?'Codex CLI':running.provider==='anthropic'?'Claude Code':'Legacy tools'}</span>:null}
  {differs&&configured?<span className="bot-model-next"><span>New tasks · {inherited?'Hub default':'Bot override'}</span><span className="bot-model-id"><ProviderLogo provider={configured.provider}/><span className="sr-only">{PROVIDER_LABELS[configured.provider]} </span>{modelLabel(configured)}</span>{configured.intensity?<span>{INTENSITY_LABELS[configured.intensity]} intensity</span>:null}{configuredProfile?<span>Shared coding runner{configuredProfile.upstream?` · Route: ${configuredProfile.upstream}`:''}</span>:null}</span>:null}
 </button>
}
