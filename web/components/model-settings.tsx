import {maxModelChoices} from '../../shared/contracts/model-shortlist.ts'
import {modelChoices} from '../../shared/contracts/model-choices.ts'
import {INTENSITY_LABELS,modelLabel} from '../../shared/contracts/model-options.ts'
import {parseModelCatalog} from '../../shared/contracts/model-catalog.ts'
import {useState} from 'react'
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {MODEL_PROVIDERS,isModelProvider,parseModelSettings,type ModelSelection,type ModelSettings} from '../../shared/contracts/model-settings.ts'
import {usePrivateSession} from './private-session'
import {SelectField} from './select-field'
import {ProviderLogo,PROVIDER_LABELS} from './provider-logo'
import {Settings2} from 'lucide-react'

export function useModelCatalog(enabled=true){
 const {scope}=usePrivateSession()
 return useQuery({queryKey:['model-catalog'],queryFn:async()=>parseModelCatalog(await scope.json<unknown>('/api/model-catalog')),enabled,staleTime:0})
}
export function ModelFields({value,onChange,fallback,disabled=false,inheritLabel='Use hub default',compact=false}:{value:ModelSelection|null;onChange:(value:ModelSelection|null)=>void;fallback?:ModelSelection;disabled?:boolean;inheritLabel?:string;compact?:boolean}){
 const catalog=useModelCatalog(),shared=catalog.data?.mode==='shared-v1'
 const choices=value&&catalog.data?modelChoices(value.provider,catalog.data):[]
 const selected=choices.find(m=>m.model===value?.model)
 const available=!!selected?.selections.some(s=>s.intensity===value?.intensity)
 const unknown=!!value&&!selected
 const visibleChoices=unknown?choices.slice(0,maxModelChoices-1):choices
 return <fieldset className="flex min-w-0 flex-col gap-3" disabled={disabled}>
  <legend className="sr-only">AI model</legend>
  <SelectField label="Provider" value={value?.provider??''} disabled={disabled||!catalog.data} options={[{value:'',label:inheritLabel,icon:<Settings2 size={18} aria-hidden="true"/>},...MODEL_PROVIDERS.map(provider=>({value:provider,label:PROVIDER_LABELS[provider],icon:<ProviderLogo provider={provider}/>,disabled:!catalog.data||!modelChoices(provider,catalog.data).some(m=>m.selections.length),description:shared&&!catalog.data?.models.some(m=>m.provider===provider)?'No qualified models yet':undefined}))]} onChange={provider=>{
   if(!isModelProvider(provider)){onChange(null);return}
   if(!catalog.data)return
   const models=modelChoices(provider,catalog.data)
   const inherited=fallback?.provider===provider?models.find(m=>m.model===fallback.model)?.selections.find(s=>s.intensity===fallback.intensity):undefined
   const next=inherited??models.find(m=>m.selections.length)?.selections[0]
   if(next)onChange(next)
  }}/>
  {value?<>
   <SelectField label="Model" value={value.model} disabled={disabled||!catalog.data} options={[...(unknown?[{value:value.model,label:`${modelLabel(value)} — current model`,disabled:true,description:'Not in the current selection'}]:[]),...visibleChoices.map(m=>({value:m.model,label:m.label,description:m.selections.length?m.description:'Awaiting capability qualification',disabled:!m.selections.length}))]} onChange={model=>{
    const choice=choices.find(m=>m.model===model)
    const next=choice?.selections.find(s=>s.intensity===value.intensity)??choice?.selections[0]
    if(next)onChange(next)
   }}/>
   {!!selected?.intensities.length&&<>
    <SelectField label="Intensity" value={value.intensity??'default'} disabled={disabled||!catalog.data} options={[{value:'default',label:'Model default',disabled:!selected.selections.some(s=>s.intensity===undefined)},...selected.intensities.map(intensity=>({value:intensity,label:INTENSITY_LABELS[intensity],description:intensity==='low'?'Less thinking, faster responses':intensity==='medium'?'A balance of speed and depth':'More thinking for demanding tasks',disabled:!selected.selections.some(s=>s.intensity===intensity)}))]} onChange={level=>{const next=selected.selections.find(s=>(s.intensity??'default')===level);if(next)onChange(next)}}/>
    <p className="text-xs text-muted">Higher intensity can take longer and use more tokens.</p>
   </>}
   {catalog.data&&unknown&&<p className="text-xs text-muted">Your saved model is outside the current list. It stays selected until you change it.</p>}
   {catalog.data&&!unknown&&!available&&<p role="alert" className="text-xs text-muted">This saved model setting is unavailable for new tasks. Choose an available model and intensity.</p>}
  </>:<p className="text-sm text-muted">{fallback?`${PROVIDER_LABELS[fallback.provider]} · ${modelLabel(fallback)}${fallback.intensity?` · ${INTENSITY_LABELS[fallback.intensity]} intensity`:''}`:'Default will be resolved when saved.'}</p>}
  {shared&&<p className="text-xs text-muted">Qualified models use the same search, computer and shared coding tools. Switching providers preserves tool permissions.</p>}
  {shared&&!catalog.data?.models.length&&<p role="status" className="text-xs text-muted">No models have completed qualification. Your operator must configure provider access and publish passing parity evidence.</p>}
  {catalog.isError&&<p role="alert">Could not load the model catalogue. <button type="button" onClick={()=>void catalog.refetch()}>Try again</button></p>}
  {!compact&&<p className="text-xs text-muted">Model and intensity changes apply to new tasks only. Queued, running and resumed tasks keep their original settings.</p>}
 </fieldset>
}

export function useModelSettings(enabled=true){
 const {scope}=usePrivateSession()
 return useQuery({queryKey:['model-settings'],queryFn:async()=>parseModelSettings(await scope.json<unknown>('/api/model-settings')),enabled,staleTime:0})
}
export function WorkspaceModelSettings(){
 const query=useModelSettings()
 return <div className="flex flex-col gap-5"><p className="settings-intro">The provider and model bots use when they have no override.</p>
 {query.data?<WorkspaceModelForm key={query.data.revision} settings={query.data}/>:query.isError?<p role="alert">Could not load model settings. <button className="button small" onClick={()=>void query.refetch()}>Try again</button></p>:<p role="status">Loading model settings…</p>}
 </div>
}
function WorkspaceModelForm({settings}:{settings:ModelSettings}){
 const [value,setValue]=useState(settings.selection),client=useQueryClient(),{scope}=usePrivateSession()
 const save=useMutation({mutationFn:async()=>parseModelSettings(await scope.json<unknown>('/api/model-settings',{selection:value,expectedRevision:settings.revision})),onSuccess:async()=>{await Promise.all([client.invalidateQueries({queryKey:['model-settings']}),client.invalidateQueries({queryKey:['workspace']})]);scope.assertActive()}})
 const changed=JSON.stringify(value)!==JSON.stringify(settings.selection)
 return <form className="flex flex-col gap-6" onSubmit={e=>{e.preventDefault();if(changed)save.mutate()}}><ModelFields value={value} onChange={setValue} fallback={value===null&&settings.selection!==null?undefined:settings.effective} inheritLabel="Use deployment default" disabled={save.isPending}/>{value===null&&settings.selection!==null&&<p className="text-sm text-muted">The operator’s deployment default will take effect when saved.</p>}{save.error&&<p role="alert" className="error">{save.error.message} <button type="button" className="button small" onClick={()=>void client.invalidateQueries({queryKey:['model-settings']})}>Refresh settings</button></p>}<div className="settings-save-bar"><p role="status">{changed?'Unsaved changes.':''}</p><button className="button small primary" disabled={!changed||save.isPending}>{save.isPending?'Saving…':'Save'}</button></div></form>
}
