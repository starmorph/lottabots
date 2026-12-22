import {useEffect,useRef,useState} from 'react'

const captions:Record<string,readonly string[]>={
 Thinking:[
  'Thinking it through','Turning this over','Putting the pieces together',
  'Giving this some thought','Looking at the possibilities','Working through the details',
  'Taking a closer look','Mulling it over','A little more pondering',
  'Wheels turning','Hmm, let me think','Pondering intensifies',
 ],
 Working:[
  'On it','Working away','Keeping at it','Making things happen',
  'A little work in progress','Busy with your request','Still on the case',
  'Chipping away','In the thick of it','Tinkering away',
  'Beep boop, work continues','Quietly doing bot things',
 ],
}

/** Only generic filler rotates. Tool labels and accessible announcements stay factual. */
export function ActivityCaption({label,moving}:{label:string;moving:boolean}){
 const host=useRef<HTMLSpanElement>(null),[selected,setSelected]=useState<{label:string;caption:string}|null>(null)
 const options=moving?captions[label]:undefined
 useEffect(()=>{
  const element=host.current
  if(!element||!moving)return
  // The 80px highlight travels at 90px/s, with the final 15% held offscreen.
  function resize(width:number){element?.style.setProperty('--activity-shimmer-duration',`${(width+80)/90/.85}s`)}
  resize(element.getBoundingClientRect().width)
  const observer=new ResizeObserver(entries=>{const entry=entries[0];if(entry)resize(entry.contentRect.width)})
  observer.observe(element)
  return()=>observer.disconnect()
 },[moving])
 useEffect(()=>{
  if(!options||!host.current)return
  const pool=options
  const started=performance.now()
  let remaining:string[]=[],previous=''
  function next(){
   if(!remaining.length){
    remaining=pool.map(caption=>({caption,order:Math.random()})).sort((a,b)=>a.order-b.order).map(item=>item.caption)
    if(remaining[0]===previous)remaining.push(...remaining.splice(0,1))
   }
   previous=remaining.shift()??label
   setSelected({label,caption:previous})
  }
  next()
  const preference=matchMedia('(prefers-reduced-motion: reduce)')
  let visible=false,timer:ReturnType<typeof setTimeout>|undefined
  function sync(){
   clearTimeout(timer)
   if(!visible||document.hidden||preference.matches)return
   const elapsed=performance.now()-started
   if(elapsed>=60_000){
    setSelected({label,caption:label==='Thinking'?'Taking a little longer':'Still working on this'})
    return
   }
   timer=setTimeout(()=>{if(performance.now()-started<60_000)next();sync()},Math.min(6000+Math.random()*3000,60_000-elapsed))
  }
  const observer=new IntersectionObserver(entries=>{visible=entries[0]?.isIntersecting??false;sync()})
  observer.observe(host.current)
  preference.addEventListener('change',sync);document.addEventListener('visibilitychange',sync)
  return()=>{clearTimeout(timer);observer.disconnect();preference.removeEventListener('change',sync);document.removeEventListener('visibilitychange',sync)}
 },[label,options])
 const caption=options?(selected?.label===label?selected.caption:options[0]??label):label
 return <span ref={host} className="activity-caption-text"><span key={caption} className="activity-caption-current">{caption}</span></span>
}
