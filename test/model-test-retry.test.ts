import test from 'node:test';
import { openRouterBody } from '../src/providers/openrouter.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createWorkflowSetup } from '../src/installation/workflow-setup.ts';
import { testProviderConnection } from '../src/providers/connection-test.ts';
import { environment, workflow } from './workflow-fixture.ts';
import { record } from '../shared/contracts/validation.ts';
import { syncProvider, ModelTestFailure } from '../web/lib/provider-sync.ts';
import { modelShortlist } from '../shared/contracts/model-shortlist.ts';

const provider = 'openrouter';
const workspaceId = 'tea-' + '1'.repeat(20);
const ids = Array.from({ length: 15 }, (_, i) => 'vendor/chat-' + i);
const yes = async () => true;
const target = ids.at(-1)!;

for (const searchable of [true, false]) {
  test(
    'failed model retains choices, fences stale tests and never publishes, searchable=' +
      searchable,
    async () => {
      const env = {
        ...environment,
        RENDER_WORKSPACE_ID: workspaceId,
        GUIDED_TEAM_SETUP: 'true',
        BRIDGE_SECRET: 'b'.repeat(40),
      };
      let calls = 0;
      let input: Record<string, unknown> = {};
      const setup = createWorkflowSetup(
        env,
        provider,
        async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === '/v1/workflows')
            return Response.json([{ workflow: { ...workflow, ownerId: workspaceId } }]);
          if (path.endsWith('/env-vars/BRIDGE_SECRET'))
            return Response.json({ value: env.BRIDGE_SECRET });
          if (path === '/v1/task-runs' && init?.method === 'POST') {
            calls++;
            const submitted = record(JSON.parse(String(init.body))).input;
            assert.ok(Array.isArray(submitted));
            input = record(submitted[0]);
            return Response.json({ id: 'trn-check' }, { status: 202 });
          }
          assert.equal(path, '/v1/task-runs/trn-check');
          const m = input.verifyModel;
          const result =
            m === ids[0]
              ? {
                  status: 'incompatible',
                  modelIssue: searchable ? 'output_limit' : 'limit',
                  step: searchable ? 'coding_agent' : 'unexpected',
                  directory: { provider, ids: ['vendor/untrusted'] },
                }
              : {
                  status: 'verified',
                  directory: { provider, ids },
                  candidateSearch: searchable,
                  ...(m ? { checkedModel: m, probeVersion: 1, upstream: 'vendor' } : {}),
                };
          return Response.json({
            id: 'trn-check',
            status: 'completed',
            results: [{ provider, nonce: input.nonce, ...result }],
          });
        },
        true,
      );
      assert.ok(setup);
      const run: Parameters<typeof syncProvider>[2] = async (body) => {
        if (!body) return setup.status();
        assert.equal(body.action, 'test');
        const res = await setup.test(body, yes);
        assert.equal(res.code, 202);
        return setup.currentState;
      };
      const list = await syncProvider(provider, await setup.status(), run, tick, false);
      assert.equal(list.candidateSearch, searchable ? true : undefined);
      await assert.rejects(
        syncProvider(provider, list, run, tick, true, ids[0]),
        (error: unknown) => {
          assert(error instanceof ModelTestFailure);
          assert.equal(error.state.failedModel, ids[0]);
          assert.equal(error.state.modelIssue, searchable ? 'output_limit' : 'limit');
          assert.equal(error.state.modelStep, searchable ? 'coding_agent' : undefined);
          assert.deepEqual(error.state.directory?.ids, ids);
          assert.equal(error.state.directory?.checks, undefined);
          assert.notEqual(error.state.revision, list.revision);
          return true;
        },
      );
      const failed = setup.currentState;
      const retry = {
        action: 'test',
        provider,
        revision: failed.revision,
        confirmed: true,
        verifyModel: target,
      };
      assert.equal((await setup.test({ ...retry, revision: list.revision }, yes)).code, 409);
      assert.equal(
        (await setup.test({ ...retry, verifyModel: 'vendor/untrusted' }, yes)).code,
        400,
      );
      assert.equal((await setup.test({ ...retry, confirmed: false }, yes)).code, 400);
      if (!searchable) assert.equal((await setup.test(retry, yes)).code, 400);
      assert.equal(calls, 2);
      const selected = searchable ? target : ids[1];
      const success = await syncProvider(provider, failed, run, tick, false, selected);
      assert.equal(success.connection, 'verified');
      assert.equal(success.failedModel, undefined);
      assert.equal(success.modelIssue, undefined);
      assert.equal(success.modelStep, undefined);
      assert.deepEqual(
        success.directory?.checks?.map((c) => c.model),
        [selected],
      );
      assert.equal(calls, 3);
    },
  );
}
async function tick() {}

test('Workflow accepts a filtered search match beyond 12 and returns only safe failure codes', async () => {
  const secret = randomUUID();
  const options = {
    env: { OPENROUTER_API_KEY: secret },
    fetch: async (url: Parameters<typeof fetch>[0]) => {
      if (String(url).endsWith('/key')) return Response.json({});
      if (String(url).endsWith('/models/user'))
        return Response.json({
          data: ids.map((id, i) => ({ id, created: 100 - i, supported_parameters: ['tools'] })),
        });
      assert(String(url).endsWith(target + '/endpoints'));
      return Response.json({ data: { endpoints: [], message: secret } });
    },
  };
  const input = { provider, nonce: randomUUID(), workflowId: workflow.id, workspaceId };
  const result = await testProviderConnection(input, options);
  assert.equal(record(result).candidateSearch, true);
  assert(!modelShortlist(ids).includes(target));
  const failure = await testProviderConnection(
    { ...input, verifyModel: target, confirmed: true },
    options,
  );
  assert.equal(failure.status, 'incompatible');
  assert.equal(record(failure).modelIssue, 'route');
  assert(!JSON.stringify(failure).includes(secret));
});

test('OpenRouter probe pins the publisher route and distinguishes a rejected request from missing tool use', async () => {
  const key = randomUUID();
  let requests = 0;
  const endpoint = { model_id: target, supported_parameters: ['tools'], status: 0 };
  const result = await testProviderConnection(
    {
      provider,
      nonce: randomUUID(),
      workflowId: workflow.id,
      workspaceId,
      verifyModel: target,
      confirmed: true,
    },
    {
      env: { OPENROUTER_API_KEY: key },
      fetch: async (url, init) => {
        if (String(url).endsWith('/key')) return Response.json({});
        if (String(url).endsWith('/models/user'))
          return Response.json({ data: [{ id: target, supported_parameters: ['tools'] }] });
        if (String(url).endsWith('/endpoints'))
          return Response.json({
            data: {
              endpoints: [
                { ...endpoint, tag: 'host/first' },
                { ...endpoint, tag: 'vendor' },
              ],
            },
          });
        requests++;
        const body = record(JSON.parse(String(init?.body)));
        assert.deepEqual(record(body.provider).only, ['vendor']);
        assert.match(String(body.instructions), /already running/);
        return Response.json(
          {
            error: {
              code: 'invalid_function_parameters',
              message: 'Invalid schema for function ' + key,
              param: 'tools[0].parameters',
            },
          },
          { status: 400 },
        );
      },
    },
  );
  assert.equal(requests, 1);
  assert.equal(result.status, 'incompatible');
  assert.equal(record(result).modelIssue, 'schema');
  assert.equal(record(result).step, 'computer');
  assert.equal(record(result).httpStatus, 400);
  assert(!JSON.stringify(result).includes(key));
});

test('pinned model checks tolerate optional SDK hints without allowing a fallback or ignoring effort', () => {
  const body = {
    model: 'vendor/chat',
    include: ['reasoning.encrypted_content'],
    parallel_tool_calls: false,
    tools: [{ type: 'function', name: 'computer' }],
  };
  const route = (extra: Record<string, unknown>) =>
    record(JSON.parse(openRouterBody(JSON.stringify({ ...body, ...extra }), 'vendor')));
  const request = route({});
  assert.deepEqual(request.provider, {
    only: ['vendor'],
    allow_fallbacks: false,
    require_parameters: false,
  });
  assert.deepEqual(request.tools, body.tools);
  assert.equal(request.parallel_tool_calls, false);
  assert.equal(record(route({ reasoning: { effort: 'high' } }).provider).require_parameters, true);
});

for (const issue of ['output_limit', 'context_limit']) {
  test('OpenRouter uses the bot budget and stops on ' + issue + ' at the image step', async () => {
    let calls = 0;
    const result = await testProviderConnection(
      {
        provider,
        nonce: randomUUID(),
        workflowId: workflow.id,
        workspaceId,
        verifyModel: target,
        confirmed: true,
      },
      {
        env: { OPENROUTER_API_KEY: randomUUID() },
        fetch: async (url, init) => {
          if (String(url).endsWith('/key')) return Response.json({});
          if (String(url).endsWith('/models/user'))
            return Response.json({ data: [{ id: target, supported_parameters: ['tools'] }] });
          if (String(url).endsWith('/endpoints'))
            return Response.json({
              data: {
                endpoints: [
                  { model_id: target, tag: 'vendor', status: 0, supported_parameters: ['tools'] },
                ],
              },
            });
          calls++;
          const body = record(JSON.parse(String(init?.body)));
          assert.equal(body.max_output_tokens, 4096);
          if (calls === 2) {
            assert.match(JSON.stringify(body.input), /data:image\/png/);
            if (issue === 'context_limit')
              return Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
          }
          const status = calls === 1 ? 'completed' : 'incomplete';
          const response = {
            id: 'resp_' + calls,
            model: target,
            status,
            output:
              calls === 1
                ? [
                    {
                      type: 'function_call',
                      name: 'computer',
                      id: 'fc_test',
                      call_id: 'call_test',
                      arguments: JSON.stringify({ action: 'screenshot' }),
                      status: 'completed',
                    },
                  ]
                : [],
            ...(calls === 2 ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
            usage: { input_tokens: 40, output_tokens: 4096, total_tokens: 4136 },
          };
          return new Response(
            'data: ' + JSON.stringify({ type: 'response.' + status, response }) + '\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          );
        },
      },
    );
    assert.equal(calls, 2);
    assert.equal(record(result).step, 'coding_agent');
    assert.equal(record(result).modelIssue, issue);
    assert.equal(record(result).checkedModel, undefined);
  });
}
