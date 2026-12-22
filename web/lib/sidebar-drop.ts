import type {Sidebar} from '../../shared/contracts/entities.ts'
import {sameSidebarGroup,sortSidebarBots} from '../../shared/contracts/bot-sidebar.ts'

export type SidebarDropRow={id:string;top:number;bottom:number}
export type SidebarMove={id:string;pinned:boolean;section:string;beforeId:string|null}

/** Project only placement, preserving fresh chat/task data from workspace polling. */
export function applySidebarMove<T extends {id:string;sidebar?:Sidebar;deletingAt?:number}>(bots:T[],move:SidebarMove):T[]{
 const bot=bots.find(bot=>bot.id===move.id)
 if(!bot||bot.deletingAt||bot.sidebar?.hidden)return bots
 const sidebar={...bot.sidebar,pinned:move.pinned,section:move.section}
 const peers=sortSidebarBots(bots.filter(peer=>peer.id!==move.id&&!peer.deletingAt&&!peer.sidebar?.hidden&&sameSidebarGroup(peer.sidebar??{},sidebar)))
 const index=move.beforeId===null?peers.length:peers.findIndex(peer=>peer.id===move.beforeId)
 if(index<0)return bots
 peers.splice(index,0,{...bot,sidebar})
 const placements=new Map(peers.map((peer,order)=>[peer.id,{...peer.sidebar,order}]))
 return bots.map(peer=>{const placement=placements.get(peer.id);return placement?{...peer,sidebar:placement}:peer})
}

/** Resolve every part of a section, including its gaps, to the same insertion boundary. */
export function sidebarDropBefore(rows:readonly SidebarDropRow[],y:number,draggedId:string):string|null{
 return rows.find(row=>row.id!==draggedId&&y<(row.top+row.bottom)/2)?.id??null
}

export function sidebarMoveChangesOrder(ids:readonly string[],draggedId:string,beforeId:string|null):boolean{
 const index=ids.indexOf(draggedId)
 return index<0||(ids[index+1]??null)!==beforeId
}
