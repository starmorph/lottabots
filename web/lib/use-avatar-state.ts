import {useEffect,useState} from 'react'
import type {Bot,Task} from './api'
import {avatarReaction} from './avatar-state.mjs'
export function useAvatarState(bot:Bot|undefined,tasks:Task[]){
 const [,tick]=useState(0)
 const reaction=bot?avatarReaction(bot,tasks):{state:'rest' as const,until:0,key:undefined}
 useEffect(()=>{if(!reaction.until)return;const timer=setTimeout(()=>tick(v=>v+1),Math.max(0,reaction.until-Date.now()+10));return()=>clearTimeout(timer)},[reaction.until])
 return reaction
}
