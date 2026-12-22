const live=new Set(['queued','dispatching','running']);
export const AVATAR_REACTION_MS=8000;
/** Derive only from structured lifecycle fields. Never inspect message prose. */
export function avatarReaction(bot,tasks,now=Date.now()) {
  const own=bot.tasks||[],active=own.find(t=>t.status==='running')||own.find(t=>live.has(t.status));
  if(active&&!bot.paused)return {state:active.status==='running'?'working':'queued',until:0,key:`${active.id}:${active.status}`};
  const latest=own.at(-1);
  if(!latest)return {state:'rest',until:0};
  const handoff=tasks.find(t=>t.parentId===latest.id&&live.has(t.status));
  if(!bot.paused&&handoff)return {state:'handoff',until:0,key:`${latest.id}:handoff:${handoff.id}`};
  const until=(latest.finishedAt||0)+AVATAR_REACTION_MS;
  if(latest.finishedAt&&now<until&&now>=latest.finishedAt){
    if(latest.status==='completed')return {state:'completed',until,key:`${latest.id}:completed`};
    if(['failed','interrupted'].includes(latest.status))return {state:'attention',until,key:`${latest.id}:${latest.status}`};
  }
  return {state:'rest',until:0};
}
