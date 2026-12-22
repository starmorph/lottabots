import test from 'node:test';
import assert from 'node:assert/strict';
import {testStore} from './database.mjs';
import {incomingChat} from '../src/chat-read-state.ts';

test('incoming message kinds exclude user posts, setup notices and outgoing handoffs',()=>{
 for(const kind of ['assistant','artifact','handoff-result'])assert(incomingChat({kind}));
 assert(incomingChat({kind:'handoff',fromBotId:'maker'}));
 for(const chat of [{kind:'user'},{kind:'system'},{kind:'system',taskId:'task'},{kind:'handoff',toBotId:'maker'}])assert.equal(!!incomingChat(chat),false);
});
test('read positions preserve later arrivals and cannot rewind across reloads or stale acknowledgements',async()=>{
 const store=await testStore('chat-read-state');
 await store.chat('scout','user','A question');assert(!((await store.bot('scout')).sidebar?.unread));
 await store.updateBotSidebar('scout',{pinned:true,section:'Research'});
 const a=await store.chat('scout','assistant','First reply'),b=await store.chat('scout','artifact','Saved a file');
 assert.equal((await store.bot('scout')).sidebar.unreadFromId,a.id);
 let bot=await store.updateBotSidebar('scout',{readThroughId:a.id});assert.equal(bot.sidebar.unread,true);assert.equal(bot.sidebar.unreadFromId,b.id);
 bot=await store.updateBotSidebar('scout',{readThroughId:b.id});assert.equal(bot.sidebar.unread,false);assert.equal(bot.sidebar.unreadFromId,null);
 bot=await store.updateBotSidebar('scout',{readThroughId:a.id});assert.equal(bot.sidebar.unread,false);
 const c=await store.chat('scout','handoff-result','Maker finished');
 bot=await store.updateBotSidebar('scout',{readThroughId:b.id});assert.equal(bot.sidebar.unreadFromId,c.id);assert.equal(bot.sidebar.pinned,true);assert.equal(bot.sidebar.section,'Research');
 assert.equal((await store.bots()).find(b=>b.id==='scout').sidebar.unreadFromId,c.id,'fresh snapshots retain unread state');
 await assert.rejects(store.updateBotSidebar('maker',{readThroughId:c.id}),/Message not found/);
 await assert.rejects(store.updateBotSidebar('scout',{readThroughId:c.id,unread:false}),/separately/);
 await store.updateBotSidebar('scout',{unread:false});bot=await store.updateBotSidebar('scout',{unread:true});assert.equal(bot.sidebar.unreadFromId,c.id);
 bot=await store.updateBotSidebar('scout',{readThroughId:c.id});assert.equal(bot.sidebar.unread,false);
});
