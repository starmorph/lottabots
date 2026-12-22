import {memo,useId} from 'react'
import type {AvatarRecipe} from '../../shared/contracts/avatar.ts'
import {defaultAvatar} from '../../shared/contracts/avatar.ts'
import type {AvatarState} from '../lib/avatar-state.mjs'
import {SHAPES,FACES,SHADES,PALETTE,avatarInk} from './avatar-parts'
import {useAvatarMotion} from './avatar-motion'
export {SHAPE_NAMES,FACE_NAMES,COLOR_NAMES,PALETTE} from './avatar-parts'
export {ACCESSORIES} from '../../shared/contracts/avatar.ts'
const faceForState:Partial<Record<AvatarState,number>>={working:4,queued:3,handoff:6,completed:2,attention:10}
const activeFaces:Partial<Record<AvatarState,readonly number[]>>={working:[4,0,3,6],queued:[3,0,3,6],handoff:[6,3,0,6]}
const stateLabel:Record<AvatarState,string>={rest:'Avatar',queued:'Task queued',working:'Working',handoff:'Waiting for a handoff',completed:'Task completed',attention:'Task needs attention'}
type Props={name:string;botId?:string;config?:AvatarRecipe;state?:AvatarState;eventKey?:string;interactive?:boolean;activityMotion?:boolean;decorative?:boolean}
export const Avatar=memo(function Avatar({name,botId,config,state='rest',eventKey,interactive=false,activityMotion=false,decorative=false}:Props){
 const recipe=config??defaultAvatar(botId??name),clipId='avatar-'+useId().replace(/[^a-zA-Z0-9_-]/g,''),shape=SHAPES[recipe.shape]
 const moving=activityMotion||interactive&&['queued','working','handoff'].includes(state)
 const {host,gaze,eyes,body,expression}=useAvatarMotion(interactive,state,eventKey,moving)
 const face=(moving?activeFaces[state]?.[expression]:undefined)??faceForState[state]??recipe.face
 return <span ref={host} className="avatar pixel-avatar" data-avatar={botId??'preview'} data-avatar-state={state} data-resting-face={recipe.face} data-face={face} data-motion="off" role={decorative?undefined:'img'} aria-hidden={decorative||undefined} aria-label={decorative?undefined:`${name}: ${stateLabel[state]}`} title={decorative?undefined:stateLabel[state]}>
 <svg ref={body} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
 {recipe.shaded?<><defs><clipPath id={clipId}><path d={shape}/></clipPath></defs><path d={shape} fill={SHADES[recipe.color]}/><g clipPath={`url(#${clipId})`}><path d={shape} transform="translate(4 -4)" fill={PALETTE[recipe.color]}/></g></>:<path d={shape} fill={PALETTE[recipe.color]}/>}
 {recipe.color>=12&&<path d={shape} fill="none" stroke="#6f7885" strokeOpacity=".65" strokeWidth="1.5"/>}
 <g ref={gaze} className="avatar-gaze"><g ref={eyes} className="avatar-eyes" fill={avatarInk(recipe.color)}><path d={FACES[face]}/></g></g>
 {recipe.accessory===1&&<><path d="M32 9V3" stroke={avatarInk(recipe.color)} strokeWidth="3"/><circle cx="32" cy="3" r="3" fill={PALETTE[recipe.color]}/></>}
 {recipe.accessory===3&&<path d="M17 24H31V37H17ZM35 24H49V37H35ZM31 29H35" stroke={avatarInk(recipe.color)} strokeWidth="3" fill="none"/>}
 </svg></span>
},(a,b)=>a.name===b.name&&a.botId===b.botId&&a.state===b.state&&a.eventKey===b.eventKey&&a.interactive===b.interactive&&a.activityMotion===b.activityMotion&&a.decorative===b.decorative&&JSON.stringify(a.config)===JSON.stringify(b.config))
