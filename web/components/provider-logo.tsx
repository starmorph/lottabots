import type {ModelProvider} from '../../shared/contracts/model-settings.ts'
import './provider-logo.css'

export const PROVIDER_LABELS:Record<ModelProvider,string>={openai:'OpenAI',anthropic:'Anthropic',openrouter:'OpenRouter',gemini:'Gemini'}
export function ProviderLogo({provider,variant='provider'}:{provider:ModelProvider;variant?:'provider'|'model'}){
 const mark=provider==='anthropic'&&variant==='model'?'claude':provider
 return <span className={`provider-logo provider-logo-${mark}`} aria-hidden="true"/>
}
