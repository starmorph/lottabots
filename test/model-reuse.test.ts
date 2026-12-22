import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { testProviderConnection } from '../src/providers/connection-test.ts';
import { modelReceipts } from '../src/providers/model-receipts.ts';
import { createWorkflowSetup } from '../src/installation/workflow-setup.ts';
import { pollCheck } from '../src/installation/connection-check.ts';
import { syncProvider } from '../web/lib/provider-sync.ts';
import { modelCheckLifetime, parseDirectory } from '../shared/contracts/model-directory.ts';
import { record } from '../shared/contracts/validation.ts';
import { environment, workflow } from './workflow-fixture.ts';

const workspaceId = 'tea-' + '1'.repeat(20),
  workflowId = workflow.id;
const provider = 'openrouter',
  model = 'vendor/chat',
  upstream = 'vendor';
const env = {
  ...environment,
  RENDER_WORKSPACE_ID: workspaceId,
  GUIDED_TEAM_SETUP: 'true',
  BRIDGE_SECRET: randomUUID(),
  OPENROUTER_API_KEY: randomUUID(),
};
const input = { workspaceId, workflowId, provider, nonce: randomUUID() };

function fixture() {
  let prompts = 0,
    route = upstream;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/key')) return Response.json({});
    if (String(url).endsWith('/models/user'))
      return Response.json({ data: [{ id: model, supported_parameters: ['tools'] }] });
    if (String(url).endsWith('/endpoints'))
      return Response.json({
        data: {
          endpoints: [{ model_id: model, tag: route, status: 0, supported_parameters: ['tools'] }],
        },
      });
    prompts++;
    const body = record(JSON.parse(String(init?.body)));
    assert(Array.isArray(body.input));
    const last = record(body.input.at(-1)).output;
    const image = JSON.stringify(body.input).match(/base64,([A-Za-z0-9+/=]+)/)?.[1];
    const png = image && Buffer.from(image, 'base64');
    const prompt =
      png && inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)))[1] ? 'red' : 'blue';
    const name = ['computer', 'coding_agent', 'web_search'][prompts - 1];
    const args = [{ action: 'screenshot' }, { prompt }, { query: last }][prompts - 1];
    const output = [
      {
        type: 'function_call',
        name,
        id: 'fc_' + prompts,
        call_id: 'call_' + prompts,
        arguments: JSON.stringify(args),
        status: 'completed',
      },
    ];
    const response = {
      id: 'resp_' + prompts,
      model,
      status: 'completed',
      output,
      usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
    };
    return new Response(
      'data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  return {
    fetch,
    count: () => prompts,
    reroute: () => {
      route = 'other';
    },
  };
}

test('standalone success can be connected after restart with no new model calls and the original expiry', async () => {
  const mock = fixture();
  const paid = await testProviderConnection(
    { ...input, verifyModel: model, confirmed: true },
    { env, fetch: mock.fetch },
  );
  assert.equal(paid.status, 'verified');
  assert.equal(mock.count(), 3);
  assert(!JSON.stringify(paid).includes(env.OPENROUTER_API_KEY));
  let dispatches = 0,
    result: unknown;
  const setup = createWorkflowSetup(
    env,
    provider,
    async (url, init) => {
      const { pathname: path, searchParams } = new URL(String(url));
      if (path === '/v1/workflows')
        return Response.json([{ workflow: { ...workflow, ownerId: workspaceId } }]);
      if (path.endsWith('/env-vars/BRIDGE_SECRET'))
        return Response.json({ value: env.BRIDGE_SECRET });
      if (path === '/v1/task-runs' && init?.method === 'POST') {
        const data = record(JSON.parse(String(init.body))).input;
        assert(Array.isArray(data));
        dispatches++;
        assert.equal(data[0].verifyModel, undefined);
        assert.equal(data[0].confirmed, undefined);
        result = await testProviderConnection(data[0], { env, fetch: mock.fetch });
        return Response.json({ id: 'trn-current' }, { status: 202 });
      }
      if (path === '/v1/task-runs') {
        assert.equal(searchParams.get('taskSlug'), workflow.slug + '/test-provider-connection');
        assert.equal(searchParams.get('workflowId'), workflowId);
        return Response.json([{ taskRun: { id: 'trn-old', status: 'completed' } }]);
      }
      const id = path.split('/').at(-1);
      return Response.json({
        id,
        status: 'completed',
        workflowId,
        results: [id === 'trn-old' ? paid : result],
      });
    },
    true,
  )!;
  let publishes = 0;
  const send: Parameters<typeof syncProvider>[2] = async (body) => {
    if (!body) return setup.status();
    if (body.action === 'publish-provider') {
      publishes++;
      return setup.currentState;
    }
    const res = await setup.test(body, async () => true);
    assert.equal(res.code, 202);
    return setup.currentState;
  };
  const pause = async () => {};
  const listing = await syncProvider(provider, await setup.status(), send, pause, false);
  assert.equal(listing.directory?.checks, undefined);
  assert.deepEqual(listing.reusable, [record(paid).receipt]);
  for (const payload of [
    { reuseModel: 'bad/model' },
    { reuseModel: model, confirmed: true },
    { reuseModel: model, verifyModel: model },
    { reuse: record(paid).receipt },
  ]) {
    assert.equal(
      (
        await setup.test(
          { provider, action: 'test', revision: listing.revision, ...payload },
          async () => true,
        )
      ).code,
      400,
    );
  }
  const connected = await syncProvider(provider, listing, send, pause, true, model, true);
  assert.deepEqual(connected.directory?.checks, [record(paid).receipt]);
  assert.equal(dispatches, 2);
  assert.equal(publishes, 1);
  assert.equal(mock.count(), 3);
});

test('wrong key, route, model, workspace, Workflow, dates and unsigned evidence never authorize a prompt or a connection', async () => {
  const mock = fixture();
  const now = Date.now();
  const receipts = modelReceipts(
    env.BRIDGE_SECRET,
    workspaceId,
    workflowId,
    provider,
    { Authorization: 'Bearer ' + env.OPENROUTER_API_KEY },
    () => now,
  )!;
  const reuse = receipts.issue(model, upstream);
  for (const patch of [
    { model: 'another/model' },
    { qualifiedAt: new Date(now - 50).toISOString() },
    { upstream: 'wrong' },
    { qualificationId: 'a'.repeat(64) },
  ])
    assert.equal(receipts.verify({ ...reuse, ...patch }), undefined);
  for (const [changes, config, time] of [
    [{}, { ...env, OPENROUTER_API_KEY: randomUUID() }, now],
    [{}, { ...env, BRIDGE_SECRET: randomUUID() }, now],
    [{ workflowId: 'wfl-other' }, env, now],
    [{ workspaceId: 'tea-other' }, { ...env, RENDER_WORKSPACE_ID: 'tea-other' }, now],
    [{}, env, now + modelCheckLifetime + 1],
    [{}, env, now - 1],
    [{ verifyModel: model, confirmed: true }, env, now],
  ] as const) {
    const checked = await testProviderConnection(
      { ...input, reuse, ...changes },
      { env: config, now: () => time, fetch: mock.fetch },
    );
    assert.equal(record(checked).modelIssue, 'stale');
  }
  mock.reroute();
  const changed = await testProviderConnection({ ...input, reuse }, { env, fetch: mock.fetch });
  assert.equal(record(changed).modelIssue, 'stale');
  const saved = parseDirectory({ provider, ids: [model] });
  const old = await pollCheck(
    {
      slug: workflow.slug,
      api: async () =>
        Response.json({
          id: 'trn-current',
          status: 'completed',
          results: [
            {
              ...input,
              status: 'verified',
              directory: saved,
              checkedModel: model,
              probeVersion: 1,
              upstream,
            },
          ],
        }),
      read: (r) => r.json(),
    },
    { ...input, reuse, verifyModel: model, deadline: now + 60000, runId: 'trn-current', saved },
  );
  assert.equal(old.connection, 'incompatible');
  assert.equal(old.directory, undefined);
  assert.equal(mock.count(), 0);
});

test('Gemini only reuses current eligible checks and never sends a prompt to reconnect', async () => {
  const gemini = 'gemini-3-flash';
  const config = { ...env, GEMINI_API_KEY: randomUUID() };
  const receipt = modelReceipts(env.BRIDGE_SECRET, workspaceId, workflowId, 'gemini', {
    'x-goog-api-key': config.GEMINI_API_KEY,
  })!.issue(gemini);
  const fetch: typeof globalThis.fetch = async (url, init) => {
    assert(!init?.body && String(url).includes('/models?'));
    return Response.json({
      models: [{ name: 'models/' + gemini, supportedGenerationMethods: ['generateContent'] }],
    });
  };
  const result = await testProviderConnection(
    { ...input, provider: 'gemini', reuse: receipt },
    { env: config, fetch },
  );
  assert.equal(record(result).reused, true);
  assert.deepEqual(record(result).receipt, receipt);
});
