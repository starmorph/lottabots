import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultAvatar,normalizeAvatar} from '../shared/contracts/avatar.ts';
import {avatarReaction,AVATAR_REACTION_MS} from '../web/lib/avatar-state.mjs';
import {testStore} from './database.mjs';

test('avatar input permits only bounded cosmetic recipes, never executable content or capabilities',()=>{
 const base=defaultAvatar('test');assert.deepEqual(normalizeAvatar(base),base);
 for(const patch of [{version:2},{shape:8},{shape:-1},{face:12},{color:'red'},{accessory:1.5},{shaded:'true'},{svg:'<script/>'},{enabledTools:['admin']}])assert.throws(()=>normalizeAvatar({...base,...patch}));
 assert.throws(()=>normalizeAvatar(null));
});

test('avatar create/edit/migration survives restart without changing bot tasks, skills or instructions',async()=>{
 const key='avatar-'+crypto.randomUUID();let store=await testStore(key);
 const original=await store.bot('scout'),skills=await store.skills('scout');
 const bot=await store.createBot({name:'Pixel'},'create-pixel');
 assert.deepEqual((await store.createBot({name:'Pixel'},'create-pixel')).avatar,bot.avatar);
 const recipe={version:1,shape:7,color:14,face:10,accessory:3,shaded:false};
 await store.updateBotProfile(bot.id,{name:'Pixel',instructions:'Stay concise.',avatar:recipe});
 await store.updateBotProfile(bot.id,{name:'Renamed',instructions:'Stay concise.'});
 await assert.rejects(store.updateBotProfile(bot.id,{name:'Oops',avatar:{...recipe,shape:99}}));
 assert.equal((await store.bot(bot.id)).name,'Renamed');
 const legacy={...original};delete legacy.avatar;await store.saveBot(legacy);
 await store.close();store=await testStore(key);
 assert.deepEqual((await store.bot(bot.id)).avatar,recipe);
 assert.deepEqual((await store.bot('scout')).avatar,defaultAvatar('scout'));
 assert.equal((await store.bot('scout')).instructions,original.instructions);
 assert.deepEqual(await store.skills('scout'),skills);
 assert.equal((await store.tasks(bot.id)).length,0);
 assert.equal((await store.desktops()).length,0);
 const fresh=await store.createBot({name:'Configured',avatar:recipe},'configured-pixel');
 assert.deepEqual(fresh.avatar,recipe);
 await assert.rejects(store.createBot({name:'Configured',avatar:{...recipe,face:2}},'configured-pixel'),/different bot profile/);
});

test('avatar reactions follow structured task ownership and expire without replaying old results',()=>{
 const now=100_000,task={id:'t',status:'running',createdAt:now};
 assert.equal(avatarReaction({paused:false,tasks:[task]},[],now).state,'working');
 assert.equal(avatarReaction({paused:true,tasks:[task]},[],now).state,'rest');
 assert.equal(avatarReaction({paused:false,tasks:[{...task,status:'queued'}]},[],now).state,'queued');
 const done={...task,status:'completed',finishedAt:now};
 assert.equal(avatarReaction({paused:false,tasks:[done]},[],now+1).state,'completed');
 assert.equal(avatarReaction({paused:false,tasks:[done]},[],now+1).key,'t:completed');
 assert.equal(avatarReaction({paused:false,tasks:[{...done}]},[],now+2).key,'t:completed');
 assert.equal(avatarReaction({paused:false,tasks:[done]},[],now+AVATAR_REACTION_MS).state,'rest');
 const children=[{id:'child',parentId:'t',status:'running'}];
 assert.equal(avatarReaction({paused:false,tasks:[done]},children,now+1).state,'handoff');
 assert.equal(avatarReaction({paused:false,tasks:[done]},children,now+1).key,'t:handoff:child');
 assert.equal(avatarReaction({paused:false,tasks:[done,{id:'new',status:'running'}]},children,now+1).state,'working');
 assert.equal(avatarReaction({paused:false,tasks:[done]},[{...children[0],parentId:'unrelated'}],now+1).state,'completed');
 for(const status of ['failed','interrupted'])assert.equal(avatarReaction({paused:true,tasks:[{...done,status}]},[],now+1).state,'attention');
 assert.equal(avatarReaction({paused:false,tasks:[]},children,now).state,'rest');
});
