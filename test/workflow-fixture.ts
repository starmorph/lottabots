import { createWorkflowSetup } from '../src/installation/workflow-setup.ts';
import type { ModelProvider } from '../shared/contracts/model-settings.ts';
import assert from 'node:assert/strict';

export const environment = {
  RENDER_WORKSPACE_ID: 'workspace',
  RENDER_GIT_REPO_SLUG: 'demo/bots',
  RENDER_GIT_COMMIT: 'a'.repeat(40),
  WORKFLOW_SLUG: 'bots',
  RENDER_API_KEY: 'fake-render-key',
};
export const workflow = {
  id: 'wfl-example',
  name: 'render-bots-tasks',
  slug: 'bots',
  ownerId: 'workspace',
  autoDeployTrigger: 'off',
  runCommand: 'node src/workflows.ts',
  buildConfig: {
    repo: 'https://github.com/demo/bots.git',
    runtime: 'node',
    buildCommand: 'npm ci --include=dev && npm run check:agent-contracts && npm run build:agent',
  },
};
export function fixture(provider: ModelProvider = 'openai') {
  const render = {
    writes: [] as { key: string; body: unknown }[],
    releases: [] as unknown[],
    reads: [] as string[],
    target: structuredClone(workflow),
    provider,
    status: 'created',
    failWrite: 0,
    loseRelease: false,
    federated: false,
    versionWorkflow: workflow.id,
  };
  const setup = createWorkflowSetup(environment, provider, async (url, init) => {
    assert.equal(
      new Headers(init?.headers).get('authorization'),
      'Bearer ' + environment.RENDER_API_KEY,
    );
    assert.equal(init?.redirect, 'error');
    const full = new URL(String(url));
    assert.equal(full.origin, 'https://api.render.com');
    const path = full.pathname;
    const value = { id: 'wfv-test', workflowId: render.versionWorkflow, status: render.status };
    if (init?.method === 'GET') {
      render.reads.push(path);
      if (path === '/v1/workflows' && full.searchParams.get('ownerId') === 'workspace')
        return Response.json([{ workflow: render.target }]);
      if (path === '/v1/services/wfl-example/env-vars/MODEL_PROVIDER')
        return Response.json({ key: 'MODEL_PROVIDER', value: render.provider });
      if (path === '/v1/services/wfl-example/env-vars/ANTHROPIC_FEDERATION_RULE_ID')
        return new Response('', { status: render.federated ? 200 : 404 });
      if (path === '/v1/workflowversions/wfv-test') return Response.json(value);
    }
    if (init?.method === 'PUT' && path.startsWith('/v1/services/wfl-example/env-vars/')) {
      render.writes.push({ key: path.split('/').pop()!, body: JSON.parse(String(init.body)) });
      return new Response(String(init.body), {
        status: render.failWrite === render.writes.length ? 403 : 200,
      });
    }
    if (init?.method === 'POST' && path === '/v1/workflowversions') {
      render.releases.push(JSON.parse(String(init.body)));
      if (render.loseRelease) throw Error('fake-provider-secret');
      return Response.json(value, { status: 201 });
    }
    throw Error('Unexpected request');
  });
  assert.ok(setup);
  return { setup, render };
}
