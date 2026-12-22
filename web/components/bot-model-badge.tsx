import type {ModelSelection} from '../../shared/contracts/model-settings.ts'
import {modelLabel} from '../../shared/contracts/model-options.ts'
import {ProviderLogo} from './provider-logo'

export function BotModelBadge({selection}:{selection:ModelSelection|null}){
 const label=selection?modelLabel(selection).replace(/^(Claude|Gemini) /,''):'No model'
 return <span className="bot-model-badge" aria-hidden="true">
  {selection&&<ProviderLogo provider={selection.provider} variant="model"/>}
  <span className="truncate">{label}</span>
 </span>
}
