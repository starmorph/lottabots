import { artifactHtmlDocument, artifactHtmlSandbox, isHtmlArtifact } from '../../shared/artifact-html'
import { ArtifactSharing } from './artifact-sharing'
import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { usePrivateSession } from './private-session'
import type { Artifact } from '../lib/api'
import { Icon } from './ui'
import { Markdown } from './markdown'
import { LoadingLabel } from './loading'
import { ArtifactRemoveConfirm, useArtifactRemoval } from './artifact-removal'
import './artifacts.css'

export function ArtifactPreview({id,onClose,onAttach,onRemoved}:{id:string;onClose:()=>void;onAttach:(id:string)=>void;onRemoved:(ids:string[])=>void}){
 const {scope}=usePrivateSession(),api=scope.json
 const [confirmRemove,setConfirmRemove]=useState(false),removal=useArtifactRemoval(id,onRemoved)
 const [downloadError,setDownloadError]=useState(''),[downloading,setDownloading]=useState(false),[sharing,setSharing]=useState(false),[source,setSource]=useState(false)
 const close=useRef(onClose);close.current=onClose
 const shareButton=useRef<HTMLButtonElement>(null),closeButton=useRef<HTMLButtonElement>(null),backButton=useRef<HTMLButtonElement>(null)
 useEffect(()=>{const opener=document.activeElement;(closeButton.current?.getClientRects().length?closeButton.current:backButton.current)?.focus();return()=>{if(opener instanceof HTMLElement&&opener.isConnected)opener.focus({preventScroll:true})}},[])
 useEffect(()=>{if(sharing)return;const dismiss=(event:KeyboardEvent)=>{if(event.key==='Escape'&&!event.defaultPrevented){event.preventDefault();close.current()}};document.addEventListener('keydown',dismiss);return()=>document.removeEventListener('keydown',dismiss)},[sharing])
 async function download(){if(downloading)return;setDownloading(true);try{setDownloadError('');const blob=await scope.blob(`/api/artifacts/${id}/file`);scope.assertActive();const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=data?.name||'file';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}catch(e){setDownloadError(e instanceof Error?e.message:'Could not download file.')}finally{setDownloading(false)}}
 const {data,error}=useQuery({queryKey:['artifact',id],queryFn:({signal})=>api<Artifact>(`/api/artifacts/${id}`,undefined,signal)})
 const preview=useQuery({queryKey:['artifact',data?.previewArtifactId],enabled:!!data?.previewArtifactId,queryFn:({signal})=>api<Artifact>(`/api/artifacts/${data?.previewArtifactId}`,undefined,signal)})
 const [media,setMedia]=useState(''),[mediaError,setMediaError]=useState(false)
 const html=useQuery({queryKey:['artifact-html',id],enabled:!!data&&isHtmlArtifact(data),queryFn:async({signal})=>(await scope.blob(`/api/artifacts/${id}/file`,signal)).text()})
 useEffect(()=>setSource(false),[id])
 useEffect(()=>{setMedia('');setMediaError(false);if(!data||(!data.mime.startsWith('image/')&&data.mime!=='application/pdf'))return;let url='',closed=false;const controller=new AbortController();void scope.blob(`/api/artifacts/${id}/file`,controller.signal).then(blob=>{if(!closed){url=URL.createObjectURL(new Blob([blob],{type:data.mime}));setMedia(url)}}).catch(()=>{if(!closed)setMediaError(true)});return()=>{closed=true;controller.abort();if(url)URL.revokeObjectURL(url)}},[data?.mime,id,scope])
 const isHtml=!!data&&isHtmlArtifact(data),text=isHtml?html.data:data?.text??preview.data?.text
 return <section className="artifact-pane" aria-label="Artifact viewer"><header className="artifact-pane-heading">
   <button ref={backButton} className="button artifact-back" onClick={onClose} aria-label="Back to chat"><Icon name="arrow"/>Chat</button>
   <div className="artifact-pane-title"><strong>{data?.name||'Artifact'}</strong>{data&&<small>Version {data.version??1} · {data.bytes.toLocaleString()} bytes</small>}</div>
   <button className="button" disabled={downloading||!data} onClick={()=>void download()}>{downloading?<LoadingLabel>Saving…</LoadingLabel>:<><Icon name="download"/>Download</>}</button>
   <button ref={shareButton} className="button primary" disabled={!data} onClick={()=>setSharing(true)}><Icon name="share" size={16}/>Share</button>
   <button ref={closeButton} className="icon-button artifact-close" aria-label="Close artifact" title="Close artifact (Esc)" onClick={onClose}><Icon name="close"/></button>
 </header>
 {data&&<div className="artifact-pane-tabs"><button aria-pressed={!source} onClick={()=>setSource(false)}>Preview</button>{text&&<button aria-pressed={source} onClick={()=>setSource(true)}>Source</button>}<button className="artifact-attach" onClick={()=>onAttach(id)}><Icon name="attach"/>Attach to message</button><button className="artifact-remove" aria-expanded={confirmRemove} disabled={removal.isPending} onClick={()=>{removal.reset();setConfirmRemove(true)}}><Trash2 aria-hidden="true"/>Remove</button></div>}
 {confirmRemove&&data&&<ArtifactRemoveConfirm className="artifact-pane-remove" name={data.name} removal={removal} onKeep={()=>setConfirmRemove(false)}/>}
 <div className={`artifact-pane-content${isHtml&&!source?' artifact-pane-content-html':''}`}>{downloadError&&<p role="alert" className="error">{downloadError}</p>}{error?<p className="error">{error.message}</p>:!data?<p role="status"><LoadingLabel>Loading file…</LoadingLabel></p>:isHtml&&html.error?<p className="error" role="alert">Couldn’t load this HTML file. You can still download it.</p>:isHtml&&html.data===undefined?<LoadingLabel>Loading dashboard…</LoadingLabel>:isHtml&&!source&&html.data!==undefined?<iframe key={id} sandbox={artifactHtmlSandbox} referrerPolicy="no-referrer" title={`${data.name} preview`} srcDoc={artifactHtmlDocument(html.data)} className="artifact-html"/>:mediaError?<p className="error" role="alert">Couldn’t load this preview. You can still download the file.</p>:media&&data.mime==='application/pdf'?<iframe sandbox="" title={data.name} src={media} className="artifact-pdf"/>:media?<img src={media} alt={data.name} onError={()=>setMediaError(true)}/>:data.mime.startsWith('image/')||data.mime==='application/pdf'?<p role="status"><LoadingLabel>Loading preview…</LoadingLabel></p>:text?<article className="artifact-document">{data.previewArtifactId&&<p className="artifact-preview-notice">Content preview · Original formatting is available in the download.</p>}{!source&&(data.mime==='text/markdown'||data.previewArtifactId)?<Markdown>{text}</Markdown>:<pre>{text}</pre>}</article>:preview.isFetching?<LoadingLabel>Loading content preview…</LoadingLabel>:<p>Download this file to open it in a compatible app.</p>}</div>
 {sharing&&data&&<ArtifactSharing artifact={data} onClose={()=>{setSharing(false);requestAnimationFrame(()=>shareButton.current?.focus())}}/>}
 </section>
}
