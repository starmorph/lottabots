import test from 'node:test';
import assert from 'node:assert/strict';
import {sandboxSourceConfig,resolveSandboxSource} from '../src/sandbox-source.ts';
const env={SANDBOX_SNAPSHOT_ID:'snp-'+'a'.repeat(20),SANDBOX_GROUP_ID:'sbg-'+'b'.repeat(20),RENDER_WORKSPACE_ID:'tea-'+'c'.repeat(20)};
const config=sandboxSourceConfig(env),now=Date.now();
const snapshot={id:config.snapshotId,sandboxGroupId:config.sandboxGroupId,status:'available',kind:'runtime',plan:'2c-4g',expiresAt:new Date(now+86400_000).toISOString()};
const group={id:config.sandboxGroupId,ownerId:config.ownerId};
test('drive bots start from base while retaining the configured sandbox group', async () => {
  const image = sandboxSourceConfig({
    SANDBOX_IMAGE_ID: 'sbb-' + 'a'.repeat(20),
    SANDBOX_IMAGE_DIGEST: 'sha256:' + 'b'.repeat(64),
    SANDBOX_GROUP_ID: group.id,
    RENDER_WORKSPACE_ID: group.ownerId,
  });
  for (const source of [config, image, null]) {
    const result = await resolveSandboxSource({}, source, { projectDrive: true });
    assert.deepEqual(result, {
      create: source ? { sandboxGroupId: group.id } : {},
      receipt: { mode: 'base' },
    });
  }
});
test('snapshot selection pins an ID and rejects incomplete or conflicting sources',()=>{
  assert.equal(sandboxSourceConfig({}),null);
  for(const key of Object.keys(env)){const invalid={...env};delete invalid[key];assert.throws(()=>sandboxSourceConfig(invalid));}
  for(const patch of [{SANDBOX_SNAPSHOT_ID:'latest'},{SANDBOX_IMAGE_ID:'sbb-'+'a'.repeat(20)},{SANDBOX_IMAGE_DIGEST:'sha256:'+'a'.repeat(64)}])assert.throws(()=>sandboxSourceConfig({...env,...patch}));
});
test('snapshot restore validates availability, expiry, plan and group before allocation',async()=>{
  const client={getGroup:async()=>group,snapshots:{get:async()=>snapshot}};
  const selected=await resolveSandboxSource(client,config,{now});
  assert.deepEqual(selected.create,{sandboxGroupId:config.sandboxGroupId,snapshotId:config.snapshotId});assert.equal(selected.receipt.mode,'snapshot');
  for(const patch of [{status:'creating'},{status:'failed'},{id:'snp-other'},{sandboxGroupId:'sbg-other'},{plan:'1c-2g'},{kind:'unknown'},{expiresAt:'invalid'},{expiresAt:new Date(now+30_000).toISOString()}]){
    await assert.rejects(resolveSandboxSource({...client,snapshots:{get:async()=>({...snapshot,...patch})}},config,{now}));
  }
  assert.equal((await resolveSandboxSource({...client,snapshots:{get:async()=>({...snapshot,kind:'filesystem',plan:'1c-2g'})}},config,{now})).receipt.kind,'filesystem');
  let lookedUp=false;
  await assert.rejects(resolveSandboxSource({getGroup:async()=>({...group,ownerId:'tea-other'}),snapshots:{get:async()=>{lookedUp=true;}}},config),/workspace/);
  assert.equal(lookedUp,false);
});
test('lookup failure is not retried and never falls back to a base sandbox',async()=>{
  let calls=0;
  await assert.rejects(resolveSandboxSource({getGroup:async()=>group,snapshots:{get:async()=>{calls++;throw new Error('transport');}}},config));
  assert.equal(calls,1);
  assert.deepEqual(await resolveSandboxSource({},null),{create:{},receipt:{mode:'base'}});
});
