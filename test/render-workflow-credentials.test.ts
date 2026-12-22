import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatch, sandboxClient, workflowStatus } from '../src/render.ts';

// The SDK caches fetch at construction. Replace the mock client without
// depending on a real API token being available in the build environment.
function clearMockClient() {
  const previous = process.env;
  try {
    process.env = { RENDER_API_KEY: 'unused-fixture' };
    sandboxClient();
  } finally {
    process.env = previous;
  }
}

test('Workflow dispatch and status use their own key while sandbox requests retain theirs', async () => {
  const names = ['RENDER_API_KEY', 'RENDER_WORKFLOW_API_KEY', 'RENDER_WORKFLOW_WORKSPACE_ID', 'RENDER_WORKSPACE_ID',
    'RENDER_USE_LOCAL_DEV', 'RENDER_LOCAL_DEV_URL', 'WORKFLOW_SLUG', 'DURABLE_EXECUTION_ENABLED'];
  const previous = names.map((name) => [name, process.env[name]] as const);
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  try {
    Object.assign(process.env, {
      RENDER_API_KEY: 'sandbox-only', RENDER_WORKFLOW_API_KEY: 'workflow-only',
      RENDER_WORKFLOW_WORKSPACE_ID: 'tea-aaaaaaaaaaaaaaaaaaaa',
      RENDER_WORKSPACE_ID: 'tea-bbbbbbbbbbbbbbbbbbbb', RENDER_USE_LOCAL_DEV: 'false',
      WORKFLOW_SLUG: 'render-bots-dx', DURABLE_EXECUTION_ENABLED: 'false',
    });
    delete process.env.RENDER_LOCAL_DEV_URL;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path === '/v1/task-runs') return Response.json({ id: 'trn-task' });
      if (path === '/v1/flow-runs') return Response.json({ id: 'frn-flow' });
      if (path.includes('sandbox')) return Response.json({ id: 'sbx-example' });
      return Response.json({ id: path.split('/').at(-1), status: 'completed' });
    };
    assert.equal(await dispatch('run-bot', 'task'), 'trn-task');
    process.env.DURABLE_EXECUTION_ENABLED = 'true';
    assert.equal(await dispatch('run-bot', 'task'), 'frn-flow');
    assert.deepEqual(await workflowStatus('trn-task'), { id: 'trn-task', status: 'succeeded' });
    assert.deepEqual(await workflowStatus('frn-flow'), { id: 'frn-flow', status: 'succeeded' });
    await sandboxClient().get('sbx-example');
    assert.equal(requests.length, 5);
    for (const request of requests.slice(0, 4))
      assert.equal(request.headers.get('authorization'), 'Bearer workflow-only');
    assert.equal(requests[4]?.headers.get('authorization'), 'Bearer sandbox-only');
    assert.match(requests[4]?.url ?? '', /ownerId=tea-bbbbbbbbbbbbbbbbbbbb/);
    assert.deepEqual(await requests[0]?.json(), { task: 'render-bots-dx/run-bot', input: ['task'] });
    process.env.RENDER_WORKFLOW_API_KEY = '';
    await assert.rejects(dispatch('run-bot'), /must not be empty/);
    assert.equal(requests.length, 5);
    delete process.env.RENDER_WORKFLOW_API_KEY;
    await assert.rejects(dispatch('run-bot'), /Cross-workspace Workflows require/);
    assert.equal(requests.length, 5);
    delete process.env.RENDER_WORKFLOW_WORKSPACE_ID;
    await workflowStatus('trn-task');
    assert.equal(requests.at(-1)?.headers.get('authorization'), 'Bearer sandbox-only');
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    clearMockClient();
  }
});

test('the Render SDK never resends an unconfirmed task, flow or sandbox creation', async () => {
  const previous = process.env;
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  try {
    process.env = {
      RENDER_API_KEY: 'sandbox-only',
      RENDER_WORKFLOW_API_KEY: 'workflow-only',
      RENDER_WORKSPACE_ID: 'tea-bbbbbbbbbbbbbbbbbbbb',
      WORKFLOW_SLUG: 'fixture',
    };
    globalThis.fetch = async (input, init) => {
      requests.push(new Request(input, init));
      throw new TypeError('Connection closed before acknowledgement');
    };
    await assert.rejects(dispatch('run-bot', 'task'));
    process.env.DURABLE_EXECUTION_ENABLED = 'true';
    await assert.rejects(dispatch('run-bot', 'task'));
    process.env.RENDER_USE_LOCAL_DEV = 'true';
    process.env.RENDER_LOCAL_DEV_URL = 'http://127.0.0.1:8125';
    await assert.rejects(sandboxClient().create({ plan: '2c-4g', timeoutSeconds: 300 }));
    assert.deepEqual(requests.map(r => [r.method, r.url, r.headers.get('authorization')]), [
      ['POST', 'https://api.render.com/v1/task-runs', 'Bearer workflow-only'],
      ['POST', 'https://api.render.com/v1/flow-runs', 'Bearer workflow-only'],
      ['POST', 'https://api.render.com/v1/sandboxes', 'Bearer sandbox-only'],
    ]);
    assert.deepEqual(await requests[2].json(), {
      ownerId: process.env.RENDER_WORKSPACE_ID,
      plan: '2c-4g',
      timeoutSeconds: 300,
    });
  } finally {
    globalThis.fetch = originalFetch;
    process.env = previous;
    clearMockClient();
  }
});
