import test from 'node:test';
import assert from 'node:assert/strict';
import { testTenancy } from './tenancy-database.mjs';

test('a workspace cannot remove another workspace library file', async t => {
  const f = await testTenancy(t);
  const artifact = await f.A.saveArtifact({ name: 'tenant.txt', content: 'Workspace A only' });
  await assert.rejects(f.B.removeArtifact(artifact.id), /Artifact not found/);
  assert.equal((await f.A.artifact(artifact.id)).id, artifact.id);
  assert.deepEqual((await f.A.removeArtifact(artifact.id)).removedIds, [artifact.id]);
  assert.deepEqual(await f.A.artifacts(), []);
});
