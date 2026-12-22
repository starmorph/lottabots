import {useEffect,useState} from 'react'
import type {ImgHTMLAttributes} from 'react'
import {usePrivateSession} from './private-session'
import {LoadingIndicator} from './loading'

/** Blob URLs are revoked with their private component; requests carry the identity fence. */
export function PrivateImage({src,...props}:ImgHTMLAttributes<HTMLImageElement>&{src:string}){
 const {scope}=usePrivateSession(),[image,setImage]=useState(''),[failed,setFailed]=useState(false)
 useEffect(()=>{
  let closed=false,url='';const controller=new AbortController();setImage('');setFailed(false)
  void scope.blob(src,controller.signal).then(blob=>{if(!closed){url=URL.createObjectURL(blob);setImage(url)}}).catch(()=>{if(!closed)setFailed(true)})
  return()=>{closed=true;controller.abort();if(url)URL.revokeObjectURL(url)}
 },[scope,src])
 return image&&!failed?<img {...props} src={image} onError={()=>setFailed(true)}/>:<span className={`loading-image ${props.className||''}`} role="img" aria-label={failed?'Image unavailable':'Loading image'}>{!failed&&<LoadingIndicator/>}</span>
}
