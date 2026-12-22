import {useQuery} from '@tanstack/react-query'
import {usePrivateSession} from './private-session'
import {PersonAvatar} from './person-avatar'
import {personPhotoUrl} from '../../shared/contracts/person-photo.ts'
import './account-controls.css'
import {Settings} from 'lucide-react'
import {Icon} from './ui'

type Props={
 label:string
 compact?:boolean
 onNew?:()=>void
 onSettings:()=>void
}

export function AccountControls({label,compact=false,onNew,onSettings}:Props){
 const {scope}=usePrivateSession()
 const user=scope.identity.user
 const photo=useQuery({
  queryKey:['account-photo',user.id],
  queryFn:async({signal})=>{
   const value=await scope.json<unknown>('/api/account/photo',undefined,signal)
   return value&&typeof value==='object'&&'photoUrl' in value?personPhotoUrl(value.photoUrl,user.id)??null:null
  },
  refetchInterval:60_000,
  retry:false,
 })
 const person={...user,label,photoUrl:photo.data??undefined}
 return <footer className={`roster-footer${compact?' roster-footer-compact':''}`}>
  <div className="account-label" title={label} aria-label={compact?label:undefined}><PersonAvatar person={person}/>{!compact&&<span>{label}</span>}</div>
  <div className="account-actions">
   <button type="button" className="icon-button" aria-label="Settings" title="Settings" onClick={onSettings}><Settings size={17} aria-hidden="true"/></button>
   {compact&&<button type="button" className="icon-button" aria-label="New bot" title="New bot" onClick={onNew}><Icon name="plus" size={21}/></button>}
  </div>
 </footer>
}
