import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentPluginCatalogs, marketplacePlugins } from '../src/agent-plugins/catalog.ts';
import { parseAgentPluginCatalog } from '../shared/contracts/agent-plugins.ts';

const document = {
  name: 'openai-api-curated',
  plugins: [
    {
      name: 'figma',
      source: { command: 'never execute me', token: 'secret' },
      policy: { installation: 'AVAILABLE' },
      category: 'Creativity',
      interface: { displayName: 'Figma' },
    },
  ],
};
test('catalog projects metadata, honors provider policy and rejects duplicate identity', () => {
  const result = marketplacePlugins('codex', {
    ...document,
    plugins: [
      ...document.plugins,
      { name: 'blocked', policy: { installation: 'NOT_AVAILABLE' } },
      { name: 'chat-only', policy: { products: ['CHATGPT'] } },
    ],
  });
  assert.deepEqual(
    result.map((p) => p.id),
    ['figma@openai-api-curated'],
  );
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal('source' in result[0]!, false);
  assert.throws(() =>
    marketplacePlugins('codex', {
      ...document,
      plugins: [...document.plugins, ...document.plugins],
    }),
  );
  assert.throws(() => marketplacePlugins('claude_code', document));
});
test('deduplicates fetches, caches successful metadata and labels bounded stale fallback', async () => {
  let now = 1_000_000,
    calls = 0,
    fail = false;
  const catalogs = new AgentPluginCatalogs({
    now: () => now,
    request: async (url, options) => {
      calls++;
      assert.equal(String(url).includes('api_marketplace.json'), true);
      assert.equal(options?.redirect, 'error');
      if (fail) throw new Error('private upstream details');
      return Response.json(document);
    },
  });
  const [first, second] = await Promise.all([catalogs.read('codex'), catalogs.read('codex')]);
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(parseAgentPluginCatalog(first), first);
  first.plugins.length = 0;
  assert.equal((await catalogs.read('codex')).plugins.length, 1);
  now += 16 * 60_000;
  fail = true;
  assert.equal((await catalogs.read('codex')).stale, true);
  assert.equal((await catalogs.read('codex')).stale, true);
  assert.equal(calls, 2);
  now += 25 * 60 * 60_000;
  await assert.rejects(catalogs.read('codex'), /temporarily unavailable/);
});
test('rejects oversized responses and sanitizes upstream failures', async () => {
  const catalog = new AgentPluginCatalogs({
    request: async () => new Response('x'.repeat(2_000_001)),
  });
  await assert.rejects(catalog.read('codex'), /temporarily unavailable/);
});
test('Claude marketplace entries normalize without executing download helpers', () => {
  const result = marketplacePlugins('claude_code', {
    name: 'claude-plugins-official',
    plugins: [
      {
        name: 'figma',
        description: 'Design\n tools',
        source: {
          source: 'url',
          url: 'https://untrusted.example/plugin',
          headersHelper: 'read secret',
        },
      },
    ],
  });
  assert.equal(result[0]?.description, 'Design  tools');
  assert.equal(result[0]?.id, 'figma@claude-plugins-official');
  assert.equal(JSON.stringify(result).includes('headersHelper'), false);
});
