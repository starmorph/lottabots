import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sharedCodingGateway} from '../src/coding/shared-gateway.ts';
import {runSharedCoding} from '../workspace/shared-coding.ts';
import {qualifiedSelection} from '../src/providers/catalog.ts';
import {fixtureCatalog} from './helpers/model-catalog.ts';
import type {ModelInput,ModelResult} from '../shared/contracts/model.ts';
const selected={provider:'gemini',model:'gemini-3.8-flash'} as const;
const selection=qualifiedSelection(selected,fixtureCatalog(selected));
const usage={...selected,known:true,inputTokens:1,outputTokens:1,totalTokens:2};
const call=(id:number,body='{}')=>({id,path:'/render/coding/turn',body});
const tool:ModelResult={content:[{type:'tool_use',id:'command_1',name:'run_command',input:{command:"printf 'executed once' > result.txt; printf 'full output'"}}],stop_reason:'tool_use'};
const capture={complete:true,stdoutBytes:0,stderrBytes:0,capturedStdoutBytes:0,capturedStderrBytes:0,limitBytes:1000000};
test('shared coding executes local commands once, retains output, replays selected-model history and accounts before execution',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'shared-coding-test-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const seen:ModelInput[]=[];let authorized=0;const receipts:number[]=[];
  const gateway=sharedCodingGateway({selection,prompt:'Create result.txt',authorize:async()=>{authorized++;},onUsage:async(u,turn)=>{assert.deepEqual(u,usage);receipts.push(turn);},model:async input=>{
    seen.push(structuredClone({...input,onUsage:undefined}));await input.onUsage?.(usage);
    return seen.length===1?tool:{content:[{type:'text',text:'Created result.txt; verified.'}],stop_reason:'end_turn'};
  }});
  const result=await runSharedCoding({cwd:directory,env:{PATH:'/usr/bin:/bin'},exchangeDirectory:directory,exchange:async(id,body)=>{
    const reply=await gateway.request(call(id,body));assert.equal(receipts.length,id);return JSON.parse(reply.body) as unknown;
  }});
  assert.equal(result.status,0);assert.equal(result.outputCapture.complete,true);assert.match(result.stdout,/full output.*Created result.txt/);
  assert.equal(await readFile(join(directory,'result.txt'),'utf8'),'executed once');assert.deepEqual(receipts,[0,1]);assert.equal(authorized,4);
  assert.equal(gateway.model,selection.model);assert.match(JSON.stringify(seen[1].messages),/command_1.*full output/);
  await assert.rejects(gateway.request(call(3)),/repeated/);
});
test('shared coding rejects missing accounting, changed prompts, repeated turns and incomplete command observations',async()=>{
  const make=(model:(i:ModelInput)=>Promise<ModelResult>,onUsage=async()=>{})=>sharedCodingGateway({selection,prompt:'task',authorize:async()=>{},onUsage,model});
  await assert.rejects(make(async()=>tool).request(call(1)),/usage/);
  await assert.rejects(make(async i=>{await i.onUsage?.(usage);return tool;},async()=>{throw new Error('lost usage');}).request(call(1)),/lost usage/);
  const gateway=make(async i=>{await i.onUsage?.(usage);return tool;});
  await assert.rejects(gateway.request(call(1,'{"model":"escape"}')),/initial/);
  await gateway.request(call(1));await assert.rejects(gateway.request(call(1)),/repeated/);
  await assert.rejects(gateway.request(call(2,JSON.stringify({result:{stdout:'',stderr:'',status:1,outputCapture:{...capture,complete:false,reason:'timeout'}}}))),/complete output/);
});
test('lost coding reply preserves output and never reruns the completed command',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'coding-uncertain-'));t.after(()=>rm(directory,{recursive:true,force:true}));let requests=0;
  const result=await runSharedCoding({cwd:directory,env:{PATH:'/usr/bin:/bin'},exchangeDirectory:directory,exchange:async()=>{
    if(++requests===1)return {command:"printf 'one\n' >> effects.txt; printf 'retained'"};
    throw new Error('unknown receipt');
  }});
  assert.equal(result.status,1);assert.equal(requests,2);assert.equal(result.stdout,'retained');assert.match(result.error??'',/not confirmed/);
  assert.equal(await readFile(join(directory,'effects.txt'),'utf8'),'one\n');
});
