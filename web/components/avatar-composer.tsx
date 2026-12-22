import {useState} from 'react'
import {Avatar,SHAPE_NAMES,FACE_NAMES,COLOR_NAMES,PALETTE,ACCESSORIES} from './avatar'
import type {AvatarRecipe} from '../../shared/contracts/avatar.ts'
import {AVATAR_COUNTS} from '../../shared/contracts/avatar.ts'
export function AvatarComposer({name,value,onChange,initial,disabled=false,initialOpen=false}:{name:string;value:AvatarRecipe;onChange:(recipe:AvatarRecipe)=>void;initial:AvatarRecipe;disabled?:boolean;initialOpen?:boolean}){
 const [expanded,setExpanded]=useState(initialOpen)
 function randomize(){const random=crypto.getRandomValues(new Uint32Array(4));onChange({...value,shape:random[0]%AVATAR_COUNTS.shape,color:random[1]%AVATAR_COUNTS.color,face:random[2]%AVATAR_COUNTS.face,accessory:ACCESSORIES[random[3]%ACCESSORIES.length].id})}
 return <details className="avatar-editor" open={expanded} onToggle={e=>setExpanded(e.currentTarget.open)}><summary aria-label="Customize avatar"><Avatar name={name||'New bot'} config={value}/><span>Appearance<span className="avatar-editor-hint">Make this bot yours</span></span></summary>
 <fieldset disabled={disabled} className="avatar-editor-body"><legend className="sr-only">Avatar appearance</legend>
 <div className="avatar-stage"><Avatar name={name||'New bot'} config={value} interactive/><span>{name||'Your bot'}</span></div>
 <div className="avatar-controls"><fieldset><legend>Shape · {SHAPE_NAMES[value.shape]}</legend><div className="avatar-choices shapes">{SHAPE_NAMES.map((label,shape)=><button type="button" key={label} aria-label={`${label} shape`} aria-pressed={value.shape===shape} onClick={()=>onChange({...value,shape})}><Avatar name={label} config={{...value,shape}} decorative/></button>)}</div></fieldset>
 <fieldset><legend>Color · {COLOR_NAMES[value.color]}</legend><div className="avatar-choices colors">{COLOR_NAMES.map((label,color)=><button type="button" key={label} aria-label={`${label} color`} aria-pressed={value.color===color} onClick={()=>onChange({...value,color})}><span style={{background:PALETTE[color]}}/></button>)}</div></fieldset>
 <fieldset><legend>Resting eyes · {FACE_NAMES[value.face]}</legend><div className="avatar-choices faces">{FACE_NAMES.map((label,face)=><button type="button" key={label} aria-label={`${label} eyes`} aria-pressed={value.face===face} onClick={()=>onChange({...value,face})}><Avatar name={label} config={{...value,face,accessory:0}} decorative/></button>)}</div></fieldset>
 <fieldset><legend>Accessory</legend><div className="avatar-accessories">{ACCESSORIES.map(({name:label,id:accessory})=><button type="button" key={label} aria-pressed={(value.accessory===2?0:value.accessory)===accessory} onClick={()=>onChange({...value,accessory})}>{label}</button>)}</div></fieldset>
 <label className="avatar-shading"><input type="checkbox" checked={value.shaded} onChange={e=>onChange({...value,shaded:e.target.checked})}/>Soft shading</label>
 <div className="avatar-editor-actions"><button type="button" className="button small" onClick={randomize}>Randomize</button><button type="button" className="button small" onClick={()=>onChange({...initial})}>Reset</button></div>
 <p className="avatar-editor-note">Appearance only. Your bot’s skills and instructions stay separate.</p>
 </div></fieldset></details>
}
