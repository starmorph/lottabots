import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FileText, FileSpreadsheet, Presentation, ArrowUpRight } from 'lucide-react'
import type { Artifact } from '../lib/api'
import { usePrivateSession } from './private-session'
import { PrivateImage } from './private-image'

export function ArtifactCard({artifact,onOpen,compact=false}:{artifact:Artifact;onOpen:()=>void;compact?:boolean}){
 const {scope}=usePrivateSession(),ref=useRef<HTMLButtonElement>(null),[visible,setVisible]=useState(false)
 useEffect(()=>{const el=ref.current;if(!el)return;const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting)){setVisible(true);observer.disconnect()}});observer.observe(el);return()=>observer.disconnect()},[])
 const textId=artifact.previewArtifactId??artifact.id
 const textual=!!artifact.previewArtifactId||artifact.mime.startsWith('text/')||artifact.mime==='application/json'
 const {data}=useQuery({queryKey:['artifact',textId],enabled:visible&&textual,queryFn:({signal})=>scope.json<Artifact>(`/api/artifacts/${textId}`,undefined,signal)})
 const Image=artifact.mime.startsWith('image/'),Spreadsheet=artifact.mime.includes('spreadsheet')||artifact.mime==='text/csv',Slides=artifact.mime.includes('presentation')
 const Symbol=Spreadsheet?FileSpreadsheet:Slides?Presentation:FileText
 const kind=Image?'Image':Spreadsheet?'Spreadsheet':Slides?'Presentation':artifact.mime==='application/pdf'?'PDF':'Document'
 return <button ref={ref} className={`artifact-result-card${compact?' compact':''}`} aria-label={`Open ${artifact.name}`} onClick={onOpen}>
  {!compact&&<div className={`artifact-result-preview${Image?' image':''}`} aria-hidden="true">{Image?<PrivateImage src={`/api/artifacts/${artifact.id}/file`} alt="" loading="lazy"/>:<div><Symbol size={20}/><strong>{artifact.name}</strong><p>{data?.text?.slice(0,450)||artifact.description||`${kind} ready to open`}</p></div>}</div>}
  <div className="artifact-result-label"><Symbol size={20}/><span><strong>{artifact.name}</strong><small>{kind} · v{artifact.version??1} · {Math.max(1,Math.round(artifact.bytes/1024))} KB</small></span><ArrowUpRight size={16}/></div>
 </button>
}
