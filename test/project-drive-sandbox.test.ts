import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  confirmProjectDrive,
  createProjectSandbox,
  projectDriveMount,
} from '../src/project-drives/sandbox.ts';

test('drive-backed creation pins the Render workspace, source and single mount in one request', async () => {
  const id = randomUUID();
  const options = {
    plan: '2c-4g',
    timeoutSeconds: 600,
    networkPolicy: { type: 'allow-all' as const },
  };
  const env = { RENDER_WORKSPACE_ID: 'tea-test', RENDER_API_KEY: 'test' };
  for (const source of [{ image: 'sbb-image' }, { snapshotId: 'snp-snapshot' }, {}]) {
    const request: typeof fetch = async (url, init) => {
      assert.equal(url, 'https://api.render.com/v1/sandboxes');
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init?.body)), {
        ...options,
        ownerId: 'tea-test',
        sandboxGroupId: 'sbg-test',
        ...(source.image ? { buildId: source.image } : {}),
        ...(source.snapshotId ? { snapshotId: source.snapshotId } : {}),
        sharedFilesystems: [{ name: `render-bots-${id}`, mountPath: '/mnt/render-bots-project' }],
      });
      return Response.json({ id: 'sbx-test' });
    };
    assert.deepEqual(
      await createProjectSandbox(id, { ...source, sandboxGroupId: 'sbg-test' }, options, {
        env,
        request,
      }),
      { id: 'sbx-test' },
    );
  }
  let creates = 0;
  await assert.rejects(
    createProjectSandbox(id, { sandboxGroupId: 'sbg-test' }, options, {
      env,
      request: async () => {
        creates++;
        throw new Error('lost response');
      },
    }),
  );
  assert.equal(creates, 1);
  const sandbox = { sharedFilesystems: [projectDriveMount(id)] };
  confirmProjectDrive(sandbox, id);
  confirmProjectDrive({});
  assert.throws(() => confirmProjectDrive({}, id));
  assert.throws(() => confirmProjectDrive(sandbox, randomUUID()));
  assert.throws(() => confirmProjectDrive(sandbox));
});
