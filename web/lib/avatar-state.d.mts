import type {Bot,Task} from './api';
export type AvatarState='rest'|'queued'|'working'|'handoff'|'completed'|'attention';
export const AVATAR_REACTION_MS:number;
export function avatarReaction(bot:Pick<Bot,'tasks'|'paused'>,tasks:Task[],now?:number):{state:AvatarState;until:number;key?:string};
