import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { testProviderConnection } from '../src/providers/connection-test.ts';
import { createWorkflowSetup } from '../src/installation/workflow-setup.ts';
import { environment, workflow } from './workflow-fixture.ts';
import { record } from '../shared/contracts/validation.ts';
import { environmentFrom } from '../web/lib/workflow-environment.ts';

const workspaceId = 'tea-' + '1'.repeat(20);
const workflowId = workflow.id;
const envId = 'evm-' + '2'.repeat(20);
const sub = 'workspace:' + workspaceId + ':environment:' + envId + ':service:' + workflowId;
const issuer = 'https://oidc.render.com/' + workspaceId;
const yes = async () => true;
const secret = 'private-fixture-do-not-return';

for (const provider of ['openai', 'anthropic'] as const) {
  test(
    provider + ' verifies the projected identity with one exchange and redacts errors',
    async () => {
      const env = {
        MODEL_PROVIDER: provider,
        MODEL_AUTH_MODE: 'workload-identity',
        RENDER_SERVICE_ID: workflowId,
        RENDER_WORKSPACE_ID: workspaceId,
        OPENAI_SERVICE_ACCOUNT_ID: 'account',
        OPENAI_IDENTITY_PROVIDER_ID: 'idp',
        OPENAI_IDENTITY_TOKEN_FILE: '/openai',
        ANTHROPIC_IDENTITY_TOKEN_FILE: '/anthropic',
        ANTHROPIC_ORGANIZATION_ID: 'org',
        ANTHROPIC_SERVICE_ACCOUNT_ID: 'account',
        ANTHROPIC_FEDERATION_RULE_ID: 'rule',
      };
      const input = { provider, nonce: randomUUID(), workspaceId, workflowId };
      let calls = 0,
        reads = 0;
      let reject = false;
      let subject = sub;
      const opts = {
        env,
        readToken: async (path: string) => {
          reads++;
          assert.equal(path, '/' + provider);
          return (
            'a.' +
            Buffer.from(
              JSON.stringify({
                iss: issuer,
                aud: 'api.' + provider + '.com',
                sub: subject,
                exp: Math.floor(Date.now() / 1000) + 3600,
              }),
            ).toString('base64url') +
            '.b'
          );
        },
        fetch: async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if(String(url).includes('/v1/models')){
            assert.equal(init?.redirect,'error');
            assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+secret);
            return Response.json({data:[{id:provider==='openai'?'gpt-next':'claude-next',privateInfo:secret}]});
          }
          calls++;
          assert.equal(
            String(url),
            provider === 'openai'
              ? 'https://auth.openai.com/oauth/token'
              : 'https://api.anthropic.com/v1/oauth/token',
          );
          assert.equal(init?.redirect, 'error');
          if (reject) return new Response(secret, { status: 403 });
          return Response.json({ token_type: 'Bearer', access_token: secret, expires_in: 3600 });
        },
      };
      assert.deepEqual(await testProviderConnection(input, opts), {
        provider,
        nonce: input.nonce,
        status: 'verified',
        subject: sub,
        directory:{provider,ids:[provider==='openai'?'gpt-next':'claude-next']},
      });
      reject = true;
      assert.deepEqual(await testProviderConnection(input, opts), {
        provider,
        nonce: input.nonce,
        status: 'rejected',
        subject: sub,
      });
      subject = 'workspace:' + workspaceId + ':environment:default:service:wfl-other';
      assert.equal((await testProviderConnection(input, opts)).status, 'rejected');
      assert.equal(calls, 2);
      assert.equal(reads, 3);
      assert.equal((await testProviderConnection(input, { env: {} })).status, 'missing');
    },
  );
}

test('Anthropic dashboard fallback checks the models endpoint, never sends a prompt or returns the key', async () => {
  const input = { provider: 'anthropic', nonce: randomUUID(), workspaceId, workflowId };
  const result = await testProviderConnection(input, {
    env: { MODEL_PROVIDER: 'anthropic', MODEL_AUTH_MODE: 'api-key', ANTHROPIC_API_KEY: secret },
    fetch: async (url, init) => {
      assert.equal(url, 'https://api.anthropic.com/v1/models?limit=1');
      assert.equal(init?.body, undefined);
      assert.equal(new Headers(init?.headers).get('x-api-key'), secret);
      return Response.json({ data: [] });
    },
  });
  assert.equal(result.status, 'verified');
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
});

function control(provider: 'anthropic' | 'openai', bad = false) {
  const env = {
    ...environment,
    RENDER_WORKSPACE_ID: workspaceId,
    GUIDED_TEAM_SETUP: 'true',
    BRIDGE_SECRET: 'b'.repeat(40),
  };
  let submitted = 0,
    nonce = '',
    ready = false;
  const setup = createWorkflowSetup(env, provider, async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/v1/workflows')
      return Response.json([
        { workflow: { ...workflow, ownerId: workspaceId, environmentId: envId } },
      ]);
    if (path === '/v1/services/' + workflowId + '/env-vars/BRIDGE_SECRET')
      return Response.json({ value: env.BRIDGE_SECRET });
    if (path === '/v1/task-runs' && init?.method === 'POST') {
      submitted++;
      const body = record(JSON.parse(String(init.body)));
      assert.equal(body.task, workflow.slug + '/test-provider-connection');
      assert.ok(Array.isArray(body.input));
      const received = record(body.input[0]).nonce;
      assert.ok(typeof received === 'string');
      nonce = received;
      assert.deepEqual(body.input, [{ provider, nonce, workflowId, workspaceId }]);
      return Response.json({ id: 'trn-check' }, { status: 202 });
    }
    if (path === '/v1/task-runs/trn-check')
      return Response.json({
        id: 'trn-check',
        status: ready ? 'completed' : 'running',
        results: [
          {
            nonce: bad ? 'wrong' : nonce,
            status: 'verified',
            subject: sub,
            provider,
            token: secret,
          },
        ],
      });
    throw Error('Unexpected request');
  });
  assert.ok(setup);
  return {
    setup,
    count: () => submitted,
    finish: () => {
      ready = true;
    },
  };
}

for (const provider of ['openai', 'anthropic'] as const)
  test(
    provider + ' connection check binds the run to its owner, release and unique request',
    async () => {
      const { setup, count, finish } = control(provider);
      const state = await setup.status();
      assert.deepEqual(state.identity, { workflowId, workspaceId, environmentId: envId, repository: environment.RENDER_GIT_REPO_SLUG });
      const input = { action: 'test', revision: state.revision };
      assert.equal((await setup.test({ ...input, task: 'run-bot' }, yes)).code, 400);
      assert.equal((await setup.test(input, yes)).code, 202);
      assert.equal((await setup.status()).connection, 'checking');
      assert.equal(setup.canEnable, false);
      assert.equal((await setup.test(input, yes)).code, 409);
      finish();
      const result = await setup.status();
      assert.equal(result.connection, 'verified');
      assert.equal(result.subject, sub);
      assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
      assert.equal((await setup.test(input, yes)).code, 409);
      assert.equal(count(), 1);
    },
  );

test('authorization loss prevents dispatch and mismatched results cannot report success', async () => {
  const { setup, count, finish } = control('openai', true);
  const testInput = async () => ({ action: 'test', revision: (await setup.status()).revision });
  assert.equal((await setup.test(await testInput(), async () => false)).code, 502);
  assert.equal(count(), 0);
  await setup.test(await testInput(), yes);
  finish();
  assert.equal((await setup.status()).connection, 'unavailable');
  assert.equal(count(), 1);
});

test('the production breadcrumb supplies an environment without copying an ID', () => {
  const dashboard = 'https://dashboard.render.com';
  const path = '/project/prj-example/environment/' + envId;
  assert.equal(environmentFrom(' ' + dashboard + path + '?view=list#resources '), envId);
  assert.equal(environmentFrom(envId), envId);
  assert.equal(environmentFrom('default'), 'default');
  for (const value of [
    dashboard + '/wf/wfl-example/env',
    dashboard + '/project/prj-example',
    dashboard + path + 'x',
    'https://example.org' + path,
    'https://name@dashboard.render.com' + path,
    'http://dashboard.render.com' + path,
  ])
    assert.equal(environmentFrom(value), undefined);
});

test('returning to provider setup picks up newly granted Services read without a deploy', async () => {
  const env = {
    ...environment,
    RENDER_WORKSPACE_ID: workspaceId,
    GUIDED_TEAM_SETUP: 'true',
    RENDER_SERVICE_ID: 'srv-web',
    BRIDGE_SECRET: 'b'.repeat(40),
  };
  let reads = 0;
  const setup = createWorkflowSetup(env, 'openai', async (url, init) => {
    assert.equal(init?.method, 'GET');
    const path = new URL(String(url)).pathname;
    if (path === '/v1/workflows')
      return Response.json([{ workflow: { ...workflow, ownerId: workspaceId } }]);
    if (path.endsWith('/env-vars/BRIDGE_SECRET'))
      return Response.json({ value: env.BRIDGE_SECRET });
    if (path === '/v1/services/srv-web') {
      reads++;
      if (reads === 1) return new Response(null, { status: 403 });
      return Response.json({ id: 'srv-web', ownerId: workspaceId, environmentId: envId });
    }
    throw Error('Unexpected request');
  });
  assert.ok(setup);
  const first = await setup.status();
  assert.equal(first.identity?.suggestedEnvironmentId, undefined);
  assert.equal(first.identity?.webServiceId, 'srv-web');
  assert.equal(first.identity?.repository, environment.RENDER_GIT_REPO_SLUG);
  assert.equal((await setup.status()).identity?.suggestedEnvironmentId, envId);
  assert.equal((await setup.status()).identity?.suggestedEnvironmentId, envId);
  assert.equal(reads, 2);
});

test('missing environment only gets a suggestion from the same workspace and service', async () => {
  const id = 'srv-web';
  const env = {
    ...environment,
    RENDER_WORKSPACE_ID: workspaceId,
    GUIDED_TEAM_SETUP: 'true',
    RENDER_SERVICE_ID: id,
    BRIDGE_SECRET: 'b'.repeat(40),
  };
  for (const ownerId of [workspaceId, 'tea-other']) {
    const setup = createWorkflowSetup(env, 'anthropic', async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/workflows')
        return Response.json([{ workflow: { ...workflow, ownerId: workspaceId } }]);
      if (path.endsWith('/env-vars/BRIDGE_SECRET'))
        return Response.json({ value: env.BRIDGE_SECRET });
      if (path === '/v1/services/' + id)
        return Response.json({ id, ownerId, environmentId: envId });
      throw Error('Unexpected request');
    });
    assert.ok(setup);
    const identity = (await setup.status()).identity;
    assert.equal(identity?.environmentId, undefined);
    assert.equal(identity?.suggestedEnvironmentId, ownerId === workspaceId ? envId : undefined);
  }
});

for (const provider of ['gemini', 'openrouter'] as const) {
  test(
    provider + ' checks a Dashboard key without generating a response or exposing it',
    async () => {
      const result = await testProviderConnection(
        { provider, nonce: randomUUID(), workspaceId, workflowId },
        {
          env: { MODEL_PROVIDER: provider, [provider.toUpperCase() + '_API_KEY']: secret },
          fetch: async (url, init) => {
            assert.equal(
              String(url),
              provider === 'gemini'
                ? 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1'
                : 'https://openrouter.ai/api/v1/key',
            );
            assert.equal(init?.body, undefined);
            const headers = new Headers(init?.headers);
            assert.equal(
              provider === 'gemini' ? headers.get('x-goog-api-key') : headers.get('authorization'),
              provider === 'gemini' ? secret : 'Bearer ' + secret,
            );
            return Response.json({ data: secret });
          },
        },
      );
      assert.equal(result.status, 'verified');
      assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
    },
  );
}
