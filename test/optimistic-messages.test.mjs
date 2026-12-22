import test from 'node:test';
import assert from 'node:assert/strict';
import {conversationMessages,messageConfirmed} from '../web/lib/conversation-messages.ts';
import {testStore} from './database.mjs';

const pending=(request='request-1',extra={})=>({id:`pending:${request}`,clientRequestId:request,kind:'user',content:'Send this',time:10,artifactIds:['file-1'],replyTo:{id:'reply-1',kind:'assistant',content:'Quoted answer'},...extra});
const bot=(chats=[])=>({id:'scout',chats,tasks:[],paused:false});

test('optimistic messages appear immediately with their files and quote, without altering saved state',()=>{
 const b=bot(),message=pending();
 assert.deepEqual(conversationMessages(b,[message]),[message]);
 assert.deepEqual(b.chats,[]);
 assert.equal(conversationMessages(b,[]).length,0);
});

test('a saved request replaces its local bubble even before the send response arrives',()=>{
 const message=pending(),saved={...message,id:'saved-chat',taskId:'task-1',time:20};
 assert.equal(messageConfirmed([saved],message),true);
 assert.deepEqual(conversationMessages(bot([saved]),[message]),[saved]);
 // A delayed/stale workspace snapshot cannot erase a still-pending send.
 assert.deepEqual(conversationMessages(bot(),[message]),[message]);
});

test('identical text from different submissions remains separate and older servers reconcile by acknowledged task ID',()=>{
 const saved={...pending('first'),id:'saved-first'},next=pending('second');
 assert.deepEqual(conversationMessages(bot([saved]),[next]),[saved,next]);
 const legacy={id:'legacy',kind:'user',content:'Send this',taskId:'task-1',time:20};
 assert.equal(messageConfirmed([legacy],pending()),false);
 assert.equal(messageConfirmed([legacy],pending('request-1',{taskId:'task-1'})),true);
 assert.equal(messageConfirmed([{...legacy,kind:'assistant'}],pending('request-1',{taskId:'task-1'})),false);
});

test('submission correlation survives explicit retries without creating another chat or task',async()=>{
 const store=await testStore();
 const task=await store.createTask('scout','Send this',{requestId:'optimistic-request'});
 const again=await store.createTask('scout','Send this',{requestId:'optimistic-request'});
 assert.equal(again.id,task.id);
 const chats=(await store.chats('scout')).filter(chat=>chat.taskId===task.id&&chat.kind==='user');
 assert.equal(chats.length,1);
 assert.equal(chats[0].clientRequestId,'optimistic-request');
 assert.equal(messageConfirmed(chats,pending('optimistic-request')),true);
});
