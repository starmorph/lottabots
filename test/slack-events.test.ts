import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { slackConfig } from '../src/slack/config.ts';
import { slackEvent } from '../src/slack/events.ts';
import { slackTransport } from '../src/slack/transport.ts';
import { slackPreferences, defaultSlackPreferences } from '../shared/contracts/slack.ts';

export const config = {signingSecret:'fixture-signing-secret',appId:'A123',teamId:'T123',botUserId:'U999',botToken:'xoxb-fixture-token'};
const event = {type:'event_callback',api_app_id:'A123',team_id:'T123',event:{type:'app_mention',user:'U123',channel:'C123',text:'<@U999> summarize this',ts:'1795089600.123456'}};
function signed(value:unknown,at=Date.now()) {
 const raw=Buffer.from(JSON.stringify(value)),timestamp=String(Math.floor(at/1000));
 return {raw,headers:{'x-slack-request-timestamp':timestamp,'x-slack-signature':`v0=${createHmac('sha256',config.signingSecret).update(`v0:${timestamp}:`).update(raw).digest('hex')}`}};
}
const verify=(value:unknown)=>{const r=signed(value);return slackEvent(r.raw,r.headers,config)};
test('signed Slack messages reject changed bytes, stale/future timestamps, wrong installations and malformed data',()=>{
 const now=Date.now(),r=signed(event,now),parsed=slackEvent(r.raw,r.headers,config,now);
 assert.ok(parsed&&'message' in parsed);assert.equal(parsed.message.text,'summarize this');
 assert.deepEqual(slackEvent(r.raw,r.headers,config,now+60000),parsed);
 for(const delta of [-301000,301000])assert.throws(()=>slackEvent(r.raw,r.headers,config,now+delta));
 assert.throws(()=>slackEvent(Buffer.concat([r.raw,Buffer.from(' ')]),r.headers,config,now));
 for(const patch of [{'x-slack-signature':'v0='+'0'.repeat(64)},{'x-slack-signature':[r.headers['x-slack-signature']]},{'x-slack-request-timestamp':'0'}])assert.throws(()=>slackEvent(r.raw,{...r.headers,...patch},config,now));
 for(const value of [{...event,team_id:'TOTHER'},{...event,api_app_id:'AOTHER'},{...event,event:{...event.event,text:'x'.repeat(8001)}},{...event,event:{...event.event,thread_ts:{}}}])assert.throws(()=>verify(value));
 assert.deepEqual(verify({type:'url_verification',challenge:'hello'}),{challenge:'hello'});
});
test('Slack ignores bots, edits and duplicate mention subscriptions while preserving direct/thread identity',()=>{
 for(const patch of [{bot_id:'B123'},{subtype:'message_changed'},{hidden:true},{user:config.botUserId},{type:'reaction_added'},{type:'message'}])assert.equal(verify({...event,event:{...event.event,...patch}}),null);
 const dm=verify({...event,event:{...event.event,type:'message',channel:'D123',text:'hello',thread_ts:'1795089500.123456'}});
 assert.ok(dm&&'message' in dm);assert.equal(dm.message.direct,true);assert.equal(dm.message.threadTs,'1795089500.123456');
 const followup=verify({...event,event:{...event.event,type:'message',text:'continue',thread_ts:'1795089500.123456'}});
 assert.ok(followup&&'message' in followup);assert.equal(followup.message.mention,false);
});
test('installation and preferences validate exact identifiers and explicit enabled bot choices',()=>{
 const env={SLACK_SIGNING_SECRET:config.signingSecret,SLACK_APP_ID:config.appId,SLACK_TEAM_ID:config.teamId,SLACK_BOT_USER_ID:config.botUserId,SLACK_BOT_TOKEN:config.botToken};
 assert.equal(slackConfig({}),undefined);assert.deepEqual(slackConfig(env),config);
 for(const name of Object.keys(env))assert.throws(()=>slackConfig({...env,[name]:''}));
 for(const value of [{...defaultSlackPreferences(),bots:[{botId:'one',alias:'help'}]},{...defaultSlackPreferences(),defaultBotId:'other'},{...defaultSlackPreferences(),channels:[{channelId:'*',botId:'one'}]},{...defaultSlackPreferences(),version:NaN}])assert.throws(()=>slackPreferences(value));
});
test('Slack transport checks installed identity, disables parsing and never retries uncertain posts',async()=>{
 const calls:Array<{url:string;options:RequestInit|undefined}>=[];
 const transport=slackTransport(config,async(input,options)=>{
  const url=String(input);calls.push({url,options});
  if(url.endsWith('/auth.test'))return Response.json({ok:true,team_id:config.teamId,user_id:config.botUserId,bot_id:'B123'});
  throw new Error('unknown delivery');
 });
 await assert.rejects(transport.send('D123','1795089600.1','hello'),/not verified/);
 await transport.verify();await transport.verify();
 await assert.rejects(transport.send('D123','1795089600.1','<@U123> private'),/unknown delivery/);
 assert.equal(calls.length,2);
 assert.deepEqual(JSON.parse(String(calls[1].options?.body)),{channel:'D123',thread_ts:'1795089600.1',text:'<@U123> private',mrkdwn:false,parse:'none',unfurl_links:false,unfurl_media:false});
 await assert.rejects(transport.send('D123','1795089600.1','fallback',[{type:'divider'}]),/unknown delivery/);
 assert.deepEqual(JSON.parse(String(calls[2].options?.body)).blocks,[{type:'divider'}]);
 const wrong=slackTransport(config,async()=>Response.json({ok:true,team_id:'TOTHER',user_id:config.botUserId,bot_id:'B123'}));
 await assert.rejects(wrong.verify(),/identity mismatch/);
 await assert.rejects(wrong.send('D123','1795089600.1','hello'),/not verified/);
});

test('rejected reply blocks are resent once as plain text; other failures are not retried',async()=>{
 const config={signingSecret:'s',appId:'A123',teamId:'T123',botUserId:'U999',botToken:'xoxb-fixture'};
 const warnings:string[]=[];const warn=console.warn;console.warn=(line:string)=>{warnings.push(line)};
 try{
  for(const [error,attempts] of [['invalid_blocks',2],['channel_not_found',1]] as const){
   const bodies:Record<string,unknown>[]=[];
   const transport=slackTransport(config,async(input,options)=>{
    if(String(input).endsWith('/auth.test'))return Response.json({ok:true,team_id:'T123',user_id:'U999',bot_id:'B1'});
    const body=JSON.parse(String(options?.body));bodies.push(body);
    return Response.json(body.blocks?{ok:false,error}:{ok:true});
   });
   await transport.verify();
   const sending=transport.send('D123','1.2','Rendy: hi',[{type:'divider'}]);
   if(attempts===2)await sending;else await assert.rejects(sending,/Slack request failed/);
   assert.equal(bodies.length,attempts);
   if(attempts===2){assert.ok(bodies[0].blocks);assert.equal(bodies[1].blocks,undefined);assert.equal(bodies[1].text,'Rendy: hi');}
  }
  assert.deepEqual(warnings,['Slack rejected reply blocks (invalid_blocks); sending plain text']);
 }finally{console.warn=warn}
});
