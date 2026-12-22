import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {Session} from '../src/session.ts';
import {createDesktopRelay} from '../src/desktop-relay.ts';
import {createGateway} from '../src/hosted/gateway.ts';

async function fixture(t,{gateway=false}={}){
 const s=new Session(),other=new Session();s.status=other.status='ready';
 const user={id:'login-a',userId:'a',workspaceId:'one',authorizationVersion:1};let authorized=true,member=true;
 const server=createServer((_req,res)=>res.end());
 const relay=createDesktopRelay({server,session:id=>{if(id===s.id)return s;if(id===other.id)return other;throw new Error('Missing');},authenticate:req=>authorized&&req.headers.cookie==='login=a'?user:null,assertMembership:async()=>{if(!member)throw new Error('Revoked');},isReady:()=>true,origins:['https://bots.test']});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 let entry=server,proxy;
 if(gateway){proxy=createGateway({ready:()=>true,runtimePort:()=>server.address().port,frontendPort:()=>1});proxy.listen(0,'127.0.0.1');await once(proxy,'listening');entry=proxy;}
 const base=`ws://127.0.0.1:${entry.address().port}`,sockets=[];
 const open=async(path,options={})=>{const ws=new WebSocket(base+path,options.protocols||['binary'],options);sockets.push(ws);ws.on('error',()=>{});await once(ws,'open');return ws;};
 const guest=()=>open(`/bridge/${s.id}/vnc`,{headers:{Authorization:`Bearer ${s.token}`}});
 const viewer=(ticket=relay.issue(s,user,s.epoch).ticket,options={})=>open(`/api/desktops/${s.id}/vnc`,{protocols:['binary',`ticket.${ticket}`],headers:{Cookie:'login=a',Origin:'https://bots.test',...options.headers}});
 t.after(async()=>{relay.close();for(const ws of sockets)ws.terminate();if(proxy){proxy.closeAllConnections();await new Promise(r=>proxy.close(r));}server.closeAllConnections();await new Promise(r=>server.close(r));});
 return {s,other,user,relay,guest,viewer,open,revoke:()=>{authorized=false;},revokeMembership:()=>{member=false;}};
}

test('noVNC relay forwards ordered binary input and frames through the public gateway',async t=>{
 const f=await fixture(t,{gateway:true}),guest=await f.guest();
 assert.equal(f.s.public().vncReady,true);
 const admission=once(guest,'message'),viewer=await f.viewer();
 assert.deepEqual(JSON.parse((await admission)[0]),{connect:true});
 const frame=once(viewer,'message');guest.send(Buffer.from('RFB 003.008\n'));assert.equal((await frame)[0].toString(),'RFB 003.008\n');
 const received=[];const finished=new Promise(resolve=>guest.on('message',data=>{received.push([...data]);if(received.length===3)resolve();}));
 viewer.send(Buffer.from([4,1,0,0,0,0,0,65]));viewer.send(Buffer.from([4,0,0,0,0,0,0,65]));viewer.send(Buffer.from([5,0,0,20,0,30]));await finished;
 assert.deepEqual(received,[[4,1,0,0,0,0,0,65],[4,0,0,0,0,0,0,65],[5,0,0,20,0,30]]);
});

test('guest capabilities, browser origin, login identity, epoch and one-use tickets are enforced',async t=>{
 const f=await fixture(t);
 await assert.rejects(f.open(`/bridge/${f.s.id}/vnc`,{headers:{Authorization:`Bearer ${f.other.token}`}}),/403/);
 const guest=await f.guest();
 await assert.rejects(f.viewer(f.relay.issue(f.s,f.user,f.s.epoch).ticket,{headers:{Origin:'https://evil.test'}}),/403/);
 await assert.rejects(f.viewer(f.relay.issue(f.s,f.user,f.s.epoch).ticket,{headers:{Cookie:'login=b'}}),/403/);
 const stale=f.relay.issue(f.s,f.user,f.s.epoch).ticket;f.s.control('human');await assert.rejects(f.viewer(stale),/403/);
 const ticket=f.relay.issue(f.s,f.user,f.s.epoch).ticket,admission=once(guest,'message');await f.viewer(ticket);await admission;
 await assert.rejects(f.viewer(ticket),/403/);
});

test('an agent handoff immediately closes both ends and never carries input into a new connection',async t=>{
 const f=await fixture(t),guest=await f.guest(),admission=once(guest,'message'),viewer=await f.viewer();await admission;
 const ends=Promise.all([once(guest,'close'),once(viewer,'close')]);f.s.control('agent');await ends;
 assert.equal(f.s.public().vncReady,false);
 assert.equal(f.s.public().draining,true);
 assert.throws(()=>f.s.command({action:'key',text:'Return'},'agent',f.s.epoch),/draining/);
 const fresh=await f.guest();assert.throws(()=>f.relay.issue(f.s,f.user,f.s.epoch),/unavailable/);
 assert.equal(f.s.public().draining,false);
 f.s.control('human');const nextAdmission=once(fresh,'message'),next=await f.viewer();await nextAdmission;
 const message=once(fresh,'message');next.send(Buffer.from([9]));assert.deepEqual([...(await message)[0]],[9]);
});

test('stopped sessions and draining agent commands cannot receive human input',async t=>{
 const f=await fixture(t);await f.guest();
 f.s.pending.set('agent',{delivered:true,actor:'agent'});assert.throws(()=>f.relay.issue(f.s,f.user,0),/unavailable/);f.s.pending.clear();
 const guest=f.s;guest.stop();await assert.rejects(f.viewer('a'.repeat(64)),/403/);
});

test('logout and membership revocation close established desktop streams',async t=>{
 const f=await fixture(t),guest=await f.guest(),admission=once(guest,'message'),viewer=await f.viewer();await admission;
 const ended=once(viewer,'close');f.relay.endSession(f.user.id);await ended;
 const nextGuest=await f.guest(),nextAdmission=once(nextGuest,'message'),next=await f.viewer();await nextAdmission;
 const revoked=once(next,'close');f.revokeMembership();await revoked;
});

test('a browser disconnect releases its tunnel; it cannot be silently reattached',async t=>{
 const f=await fixture(t),guest=await f.guest(),admission=once(guest,'message'),viewer=await f.viewer();await admission;
 const ended=once(guest,'close');viewer.close();await ended;
 assert.equal(f.s.vncReady,false);assert.throws(()=>f.relay.issue(f.s,f.user,0),/unavailable/);
});
