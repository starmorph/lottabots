import { useMutation, useQueryClient } from '@tanstack/react-query'
import { usePrivateSession } from './private-session'
import { LoadingLabel } from './loading'
import './artifact-removal.css'

/** Removes a library file with all its versions; the server refuses files still in use. */
export function useArtifactRemoval(id:string,onRemoved:(ids:string[])=>void){
 const {scope}=usePrivateSession(),client=useQueryClient()
 return useMutation({
  mutationFn:()=>scope.json<{removedIds:string[]}>(`/api/artifacts/${id}/remove`,{}),
  onSuccess:async({removedIds})=>{
   for(const removed of removedIds)client.removeQueries({queryKey:['artifact',removed]})
   await client.invalidateQueries({queryKey:['workspace']})
   onRemoved(removedIds)
  },
 })
}

export function ArtifactRemoveConfirm({name,removal,onKeep,className}:{name:string;removal:ReturnType<typeof useArtifactRemoval>;onKeep:()=>void;className?:string}){
 return <div className={`artifact-remove-confirm${className?` ${className}`:''}`} role="group" aria-label={`Remove ${name}`}>
  <p>Remove {name} from the library? Every version is removed for all bots, and any public link stops working. Chat history keeps its messages without the file.</p>
  {removal.error&&<p role="alert" className="error">{removal.error.message}</p>}
  <div><button type="button" disabled={removal.isPending} onClick={onKeep}>Keep file</button><button type="button" disabled={removal.isPending} onClick={()=>removal.mutate()}>{removal.isPending?<LoadingLabel>Removing…</LoadingLabel>:'Remove file'}</button></div>
 </div>
}
