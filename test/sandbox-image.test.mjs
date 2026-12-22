import test from 'node:test';
import assert from 'node:assert/strict';
import {sandboxImageConfig,resolveSandboxImage} from '../src/sandbox-image.ts';
const env={SANDBOX_GROUP_ID:'sbg-'+ 'g'.repeat(20),SANDBOX_IMAGE_ID:'sbb-'+ 'i'.repeat(20),SANDBOX_IMAGE_DIGEST:'sha256:'+ 'a'.repeat(64),RENDER_WORKSPACE_ID:'tea-'+ 'w'.repeat(20)};
test('image settings require an immutable ID, group, digest and workspace together',()=>{
  assert.equal(sandboxImageConfig({}),null);
  for(const key of Object.keys(env)){const invalid={...env};delete invalid[key];assert.throws(()=>sandboxImageConfig(invalid));}
  for(const patch of [{SANDBOX_IMAGE_ID:'render-bots:latest'},{SANDBOX_IMAGE_DIGEST:'latest'},{SANDBOX_GROUP_ID:'another-group'}])assert.throws(()=>sandboxImageConfig({...env,...patch}));
});
test('only a succeeded image with the exact digest in the selected workspace reaches create options',async()=>{
  const config=sandboxImageConfig(env),calls=[];
  const group={id:config.sandboxGroupId,ownerId:config.ownerId};
  const image={id:config.imageId,sandboxGroupId:config.sandboxGroupId,sourceDigest:config.sourceDigest,status:'succeeded'};
  const client={getGroup:async id=>{calls.push(id);return group;},images:{get:async input=>{calls.push(input);return image;}}};
  assert.deepEqual(await resolveSandboxImage(client,null),{create:{},receipt:{mode:'base'}});assert.equal(calls.length,0);
  const selected=await resolveSandboxImage(client,config);
  assert.deepEqual(selected.create,{sandboxGroupId:config.sandboxGroupId,image:config.imageId});assert.equal(selected.receipt.sourceDigest,config.sourceDigest);
  for(const patch of [{status:'pending'},{status:'failed'},{sourceDigest:'sha256:'+'b'.repeat(64)},{id:'sbb-other'},{sandboxGroupId:'sbg-other'}]){
    await assert.rejects(resolveSandboxImage({...client,images:{get:async()=>({...image,...patch})}},config),/unavailable|digest/);
  }
  calls.length=0;group.ownerId='tea-another-workspace';await assert.rejects(resolveSandboxImage(client,config),/configured workspace/);assert.equal(calls.length,1);
});
test('image lookup failures never select the base image or retry a request',async()=>{
  let calls=0;const config=sandboxImageConfig(env);
  await assert.rejects(resolveSandboxImage({getGroup:async()=>{calls++;throw new Error('network unavailable');}},config));assert.equal(calls,1);
});
