import {useCallback,useState} from 'react'

/** Ignore malformed or foreign storage values; a section is collapsed only when listed. */
export function parseCollapsedSections(raw:string|null):Set<string>{
 try{
  const value:unknown=JSON.parse(raw||'[]')
  return new Set(Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):[])
 }catch{return new Set()}
}

export function toggleCollapsedSection(collapsed:ReadonlySet<string>,key:string):Set<string>{
 const next=new Set(collapsed)
 if(!next.delete(key))next.add(key)
 return next
}

function read(storageKey:string){
 try{return parseCollapsedSections(localStorage.getItem(storageKey))}catch{return new Set<string>()}
}

/**
 * Per-viewer collapsed sidebar sections. Writes happen only on toggle, so switching
 * scopes reloads that scope's state instead of copying the previous one over it.
 */
export function useCollapsedSections(storageKey:string):{collapsed:ReadonlySet<string>;toggle:(key:string)=>void}{
 const [state,setState]=useState(()=>({storageKey,collapsed:read(storageKey)}))
 let current=state
 if(state.storageKey!==storageKey){current={storageKey,collapsed:read(storageKey)};setState(current)}
 const toggle=useCallback((key:string)=>setState(previous=>{
  const collapsed=toggleCollapsedSection(previous.collapsed,key)
  try{localStorage.setItem(previous.storageKey,JSON.stringify([...collapsed]))}catch{/* Sections still toggle without browser storage. */}
  return {storageKey:previous.storageKey,collapsed}
 }),[])
 return {collapsed:current.collapsed,toggle}
}
