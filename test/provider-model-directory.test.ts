import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverModels } from '../src/providers/model-directory.ts';
import { parseDirectory } from '../shared/contracts/model-directory.ts';
import { parseModelCatalog } from '../shared/contracts/model-catalog.ts';
import { modelChoices } from '../shared/contracts/model-choices.ts';
import { fixtureCatalog } from './helpers/model-catalog.ts';
import { deploymentSettings } from '../src/installation/deployment.ts';
import { testProviderConnection } from '../src/providers/connection-test.ts';
import { randomUUID } from 'node:crypto';

test('model discovery sorts public text candidates, discards upstream metadata and limits redirects', async () => {
  const result = await discoverModels(
    'openai',
    { Authorization: 'Bearer gpt-sensitive' },
    async (url, init) => {
      assert.equal(String(url), 'https://api.openai.com/v1/models');
      assert.equal(init?.redirect, 'error');
      return Response.json({
        data: [
          { id: 'gpt-previous', created: 1 },
          { id: 'gpt-future', created: 5, owner: 'private' },
          { id: 'gpt-image-100' },
          { id: 'gpt-retired', shutdown_date: '2020-01-01' },
          { id: 'ft:gpt-future:private' },
          { id: 'gpt-sensitive' },
          { id: 'gpt-bad\n' },
          { id: 'gpt-previous', created: 1 },
        ],
      });
    },
  );
  assert.deepEqual(result, { provider: 'openai', ids: ['gpt-future', 'gpt-previous'] });
});
test('Anthropic discovery follows a bounded cursor on the same origin and only emits IDs', async () => {
  let reads = 0;
  const result = await discoverModels('anthropic', {}, async (url, init) => {
    const page = new URL(String(url));
    assert.equal(page.origin, 'https://api.anthropic.com');
    assert.equal(new Headers(init?.headers).get('anthropic-version'), '2023-06-01');
    if (++reads === 1)
      return Response.json({
        data: [{ id: 'claude-old', created_at: '2025-01-01' }],
        has_more: true,
        last_id: 'https://elsewhere.test',
      });
    assert.equal(page.searchParams.get('after_id'), 'https://elsewhere.test');
    return Response.json({
      data: [{ id: 'claude-new', created_at: '2026-01-01', token: 'secret' }],
    });
  });
  assert.deepEqual(result?.ids, ['claude-new', 'claude-old']);
  assert.equal(reads, 2);
});
test('Gemini discovery retains generateContent candidates and strips resource prefixes', async () => {
  const result = await discoverModels('gemini', {}, async () =>
    Response.json({
      models: [
        { name: 'models/gemini-future', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-embed', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/gemini-image', supportedGenerationMethods: ['generateContent'] },
      ],
    }),
  );
  assert.deepEqual(result?.ids, ['gemini-future']);
});
test('OpenRouter uses account preferences and tool metadata, then intersects exact shared qualifications', async () => {
  const directory = await discoverModels('openrouter', {}, async (url) => {
    assert.equal(String(url), 'https://openrouter.ai/api/v1/models/user');
    return Response.json({
      data: [
        { id: 'openrouter/auto', supported_parameters: ['tools'] },
        { id: 'example/text' },
        { id: 'example/new', supported_parameters: ['tools'] },
        { id: 'example/unverified', supported_parameters: ['tools'] },
      ],
    });
  });
  assert.deepEqual(directory?.ids, ['example/unverified', 'example/new']);
  const selection = { provider: 'openrouter' as const, model: 'example/new' };
  const catalog = fixtureCatalog(selection, { ...selection, model: 'example/hidden' });
  assert.deepEqual(
    modelChoices('openrouter', { ...catalog, directory }).map((m) => m.selections),
    [[selection]],
  );
  assert.deepEqual(modelChoices('openrouter', { mode: 'legacy', models: [], directory }), []);
});
test('an optional model listing cannot leak upstream error details or undo successful authentication', async () => {
  const result = await testProviderConnection(
    {
      nonce: randomUUID(),
      provider: 'openrouter',
      workspaceId: 'tea-example',
      workflowId: 'wfl-example',
    },
    {
      env: { MODEL_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'secret' },
      fetch: async (url) =>
        String(url).endsWith('/key') ? Response.json({}) : new Response('secret', { status: 403 }),
    },
  );
  assert.equal(result.status, 'verified');
  assert.doesNotMatch(JSON.stringify(result), /directory|secret/);
});
test('a saved default must belong to its own provider list', () => {
  const directory = { provider: 'anthropic', ids: ['claude-future'] };
  const valid = {
    provider: 'anthropic',
    workspaceId: 'tea-' + '1'.repeat(20),
    model: 'claude-future',
    directory,
  };
  assert.deepEqual(deploymentSettings(valid), valid);
  assert.throws(() => deploymentSettings({ ...valid, provider: 'openai' }));
  assert.throws(() => deploymentSettings({ ...valid, model: 'claude-unknown' }));
  for (const ids of [
    [],
    ['sk-secret'],
    ['claude-new', 'claude-new'],
    ['claude-https://example.com'],
    Array.from({ length: 513 }, (_, i) => 'claude-' + i),
  ])
    assert.throws(() => parseDirectory({ ...directory, ids }));
});

test('a second provider authenticates independently and both model menus remain available', async () => {
  const env = {
    RENDER: 'true',
    MODEL_PROVIDER: 'openai',
    MODEL_AUTH_MODE: 'workload-identity',
    ANTHROPIC_AUTH_MODE: 'api-key',
    ANTHROPIC_API_KEY: 'fake-private-key',
  };
  const input = {
    provider: 'anthropic',
    nonce: randomUUID(),
    workspaceId: 'tea-example',
    workflowId: 'wfl-example',
  };
  const response = await testProviderConnection(input, {
    env,
    fetch: async (url, init) => {
      assert.equal(new URL(String(url)).origin, 'https://api.anthropic.com');
      assert.equal(new Headers(init?.headers).get('x-api-key'), env.ANTHROPIC_API_KEY);
      return Response.json({ data: [{ id: 'claude-new' }] });
    },
  });
  assert.equal(env.MODEL_PROVIDER, 'openai');
  assert.equal(response.status, 'verified');
  assert.doesNotMatch(JSON.stringify(response), /fake-private-key/);
  assert.ok('directory' in response);
  const directory = { provider: 'openai', ids: ['gpt-first'] };
  const value = {
    mode: 'legacy',
    models: [],
    directory,
    directories: { anthropic: response.directory },
  };
  const catalog = parseModelCatalog(value);
  assert.deepEqual(
    modelChoices('openai', catalog).map((item) => item.model),
    directory.ids,
  );
  assert.deepEqual(
    modelChoices('anthropic', catalog).map((item) => item.model),
    ['claude-new'],
  );
  assert.throws(() => parseModelCatalog({ ...value, directories: { anthropic: directory } }));
  assert.throws(() => parseModelCatalog({ ...value, directories: [] }));
});
