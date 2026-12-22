import {isModelProvider} from '../../shared/contracts/model-settings.ts';
import type {Bot} from '../../shared/contracts/workspace.ts'
import type {ModelSelection} from '../../shared/contracts/model-settings.ts'

export function botModelDisplay(bot:Pick<Bot,'effectiveModel'|'modelSelection'|'tasks'>){
 const configured=bot.effectiveModel??bot.modelSelection??null
 const active=bot.tasks.find(task=>task.status==='running'||task.status==='dispatching')
 const saved=active?.modelConfiguration
 const running:ModelSelection|null=saved&&isModelProvider(saved.provider)?{provider:saved.provider,model:saved.model,...(saved.intensity===undefined?{}:{intensity:saved.intensity})}:null
 const differs=!!running&&!!configured&&(running.provider!==configured.provider||running.model!==configured.model||running.intensity!==configured.intensity)
 return {configured,running,differs,inherited:!bot.modelSelection,runningProfile:saved?.executionProfile}
}
