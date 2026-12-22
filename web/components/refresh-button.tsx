import {useRef,useState} from 'react'
import {RefreshCw} from 'lucide-react'
import {LoadingIndicator} from './loading'

// Background polling should not animate or dim an otherwise idle control.
export function RefreshButton({label,className,onRefresh,disabled=false}:{label:string;className:string;onRefresh:()=>Promise<unknown>;disabled?:boolean}){
 const inFlight=useRef(false),[refreshing,setRefreshing]=useState(false)
 async function refresh(){
  if(inFlight.current)return
  inFlight.current=true;setRefreshing(true)
  try{await onRefresh()}catch{/* The owning query displays refresh errors. */}
  finally{inFlight.current=false;setRefreshing(false)}
 }
 return <button type="button" className={className} aria-label={label} title={label} aria-busy={refreshing} disabled={disabled||refreshing} onClick={()=>void refresh()}>{refreshing?<LoadingIndicator size={14}/>:<RefreshCw size={14} aria-hidden="true"/>}</button>
}
