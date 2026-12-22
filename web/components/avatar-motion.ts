import {useEffect,useRef,useState} from 'react'
import type {AvatarState} from '../lib/avatar-state.mjs'
/** Only visible avatars run local motion. Pointer events never touch React state. */
export function useAvatarMotion(enabled:boolean,state:AvatarState='rest',eventKey?:string,activityMotion=false){
 const [expression,setExpression]=useState(0)
 const body=useRef<SVGSVGElement>(null),motionAllowed=useRef(false),bodyAnimation=useRef<Animation|null>(null),lastEvent=useRef<{initialized:boolean;key?:string}>({initialized:false,key:eventKey})
 const seenEvents=useRef(new Set<string>())
 const host=useRef<HTMLSpanElement>(null),gaze=useRef<SVGGElement>(null),eyes=useRef<SVGGElement>(null)
 useEffect(()=>{
   if(!enabled||!host.current)return
   const element=host.current,preference=matchMedia('(prefers-reduced-motion: reduce)'),pointer=matchMedia('(hover: hover) and (pointer: fine)')
   let visible=false,active=false,frame=0,blinkTimer:ReturnType<typeof setTimeout>|undefined,openTimer:ReturnType<typeof setTimeout>|undefined,last={x:0,y:0}
   function reset(){gaze.current?.removeAttribute('transform');eyes.current?.style.removeProperty('transform');element.dataset.blinking='false'}
   function draw(){frame=0;const r=element.getBoundingClientRect();if(!r.width||!r.height)return;const bound=(n:number)=>Math.round(Math.max(-1.5,Math.min(1.5,n))*4)/4;gaze.current?.setAttribute('transform',`translate(${bound((last.x-r.x-r.width/2)/160)} ${bound((last.y-r.y-r.height/2)/160)})`)}
   function move(e:PointerEvent){if(e.pointerType!=='mouse')return;last={x:e.clientX,y:e.clientY};if(!frame)frame=requestAnimationFrame(draw)}
   function leave(){if(frame)cancelAnimationFrame(frame);frame=0;reset()}
   function scheduleBlink(){blinkTimer=setTimeout(()=>{if(!active)return;element.dataset.blinking='true';if(eyes.current)eyes.current.style.transform='scaleY(.12)';openTimer=setTimeout(()=>{eyes.current?.style.removeProperty('transform');element.dataset.blinking='false';if(active)scheduleBlink()},140)},4800+Math.random()*3500)}
   function stop(){active=false;motionAllowed.current=false;bodyAnimation.current?.cancel();bodyAnimation.current=null;element.dataset.bodyMotion='none';window.removeEventListener('pointermove',move);document.documentElement.removeEventListener('pointerleave',leave);clearTimeout(blinkTimer);clearTimeout(openTimer);if(frame)cancelAnimationFrame(frame);frame=0;reset();element.dataset.motion='off'}
   function sync(){const allowed=visible&&!document.hidden&&!preference.matches&&pointer.matches;if(allowed===active)return;if(!allowed){stop();return}active=true;motionAllowed.current=true;element.dataset.motion='on';window.addEventListener('pointermove',move,{passive:true});document.documentElement.addEventListener('pointerleave',leave);scheduleBlink()}
   const observer=new IntersectionObserver(entries=>{visible=entries[0]?.isIntersecting??false;sync()},{threshold:.1});observer.observe(element)
   preference.addEventListener('change',sync);pointer.addEventListener('change',sync);document.addEventListener('visibilitychange',sync)
   return()=>{stop();observer.disconnect();preference.removeEventListener('change',sync);pointer.removeEventListener('change',sync);document.removeEventListener('visibilitychange',sync)}
 },[enabled])
 useEffect(()=>{
   const previous=lastEvent.current,seen=eventKey?seenEvents.current.has(eventKey):false;lastEvent.current={initialized:true,key:eventKey}
   if(eventKey){seenEvents.current.add(eventKey);if(seenEvents.current.size>64)seenEvents.current.delete(seenEvents.current.values().next().value!)}
   if(seen||!previous.initialized||previous.key===eventKey||!eventKey||!enabled||!motionAllowed.current||!body.current)return
   const motion=state==='completed'?'bounce':state==='handoff'?'spin':null
   if(!motion)return
   bodyAnimation.current?.cancel()
   const frames=motion==='bounce'?[{transform:'translateY(0)'},{transform:'translateY(-5px)',offset:.35},{transform:'translateY(0)',offset:.7},{transform:'translateY(-1px)',offset:.85},{transform:'translateY(0)'}]:[{transform:'rotate(0deg)'},{transform:'rotate(-8deg)',offset:.15},{transform:'rotate(365deg)',offset:.85},{transform:'rotate(360deg)'}]
   const animation=body.current.animate(frames,{duration:motion==='bounce'?420:620,easing:'ease-in-out',iterations:1})
   animation.id=`avatar-${motion}:${eventKey}`;bodyAnimation.current=animation;if(host.current)host.current.dataset.bodyMotion=motion
   void animation.finished.then(()=>{if(bodyAnimation.current===animation){bodyAnimation.current=null;if(host.current)host.current.dataset.bodyMotion='none'}}).catch(()=>{})
 },[eventKey,state,enabled])
 // Waiting motion is independent of pointer tracking and only runs while its avatar is visible.
 useEffect(()=>{
   if(!activityMotion||!['queued','working','handoff'].includes(state)||!host.current)return
   const element=host.current,preference=matchMedia('(prefers-reduced-motion: reduce)')
   let visible=false,active=false,step=0,timer:ReturnType<typeof setTimeout>|undefined,animation:Animation|null=null,gazeAnimation:Animation|null=null
   function stop(){active=false;clearTimeout(timer);animation?.cancel();gazeAnimation?.cancel();animation=null;gazeAnimation=null;setExpression(0);element.dataset.activityMotion='none'}
   function schedule(delay:number){timer=setTimeout(()=>{
     if(!active||!body.current)return
     step=(step+1)%4;setExpression(step)
     const hop=state==='working'&&step%2===1
     element.dataset.activityMotion=hop?'hop':'look'
     const frames=hop
       ?[{transform:'translateY(0) scale(1)'},{transform:'translateY(1px) scale(1.08,.92)',offset:.15},{transform:'translateY(-5px) rotate(-6deg)',offset:.45},{transform:'translateY(0) scale(1.05,.95)',offset:.75},{transform:'translateY(0) scale(1)'}]
       :[{transform:'rotate(0deg)'},{transform:`rotate(${step%2===0?8:-8}deg) translateY(-2px)`,offset:.4},{transform:'rotate(0deg)'}]
     animation=body.current.animate(frames,{duration:hop?720:1100,easing:'ease-in-out'})
     // Autonomous glances also work on touch screens and decorative status avatars.
     gazeAnimation=gaze.current?.animate([{transform:'translate(0,0)'},{transform:`translate(${step%2===0?2:-2}px,-1px)`,offset:.35},{transform:'translate(0,0)'}],{duration:1300,easing:'ease-in-out'})??null
     const current=animation
     void current.finished.then(()=>{if(animation===current)element.dataset.activityMotion='none'}).catch(()=>{})
     schedule(state==='working'?2100:2900)
   },delay)}
   function sync(){const allowed=visible&&!document.hidden&&!preference.matches;if(allowed===active)return;if(!allowed){stop();return}active=true;schedule(250)}
   const observer=new IntersectionObserver(entries=>{visible=entries[0]?.isIntersecting??false;sync()},{threshold:.1});observer.observe(element)
   preference.addEventListener('change',sync);document.addEventListener('visibilitychange',sync)
   return()=>{stop();observer.disconnect();preference.removeEventListener('change',sync);document.removeEventListener('visibilitychange',sync)}
 },[activityMotion,state])
 return {host,gaze,eyes,body,expression}
}
