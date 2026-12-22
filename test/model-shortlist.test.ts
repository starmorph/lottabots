import test from 'node:test';
import assert from 'node:assert/strict';
import { modelShortlist } from '../shared/contracts/model-shortlist.ts';
import { modelChoices } from '../shared/contracts/model-choices.ts';
import { parseDirectory } from '../shared/contracts/model-directory.ts';
import { discoverModels } from '../src/providers/model-directory.ts';
import { fixtureCatalog } from './helpers/model-catalog.ts';

test('specialist tags work across publishers without hiding general-purpose models', () => {
  const ids = [
    'gpt-future-healthcare',
    'gpt-search-api',
    'gpt-next-codex',
    'claude-computer-use',
    'claude-finance',
    'gemini-9-robotics-er',
    'google/gemini-8-tts',
    'example/qwen-coder:free',
    'publisher/medgemma-12',
    'vendor/sonar-pro',
    'publisher/assistant-reranker',
    'vendor/translation-next',
    'vendor/clinical',
    'vendor/example-deep-research',
    'vendor/IMAGE-new',
  ];
  const defaults = [
    'health/assistant',
    'gpt-mini',
    'claude-opus',
    'gemini-flash',
    'publisher/visionary-general',
  ];
  assert.deepEqual(modelShortlist([...ids, ...defaults]), defaults);
});
test('existing directories still parse, aliases win over snapshots, and saved IDs are untouched', () => {
  const ids = [
    'gpt-future-healthcare',
    'gpt-alpha-2026-03-14',
    'gpt-next',
    'gpt-alpha',
    'gpt-solo-20261202',
    'gpt-solo-20260910',
    'gpt-next-latest',
  ];
  const directory = parseDirectory({ provider: 'openai', ids });
  assert.deepEqual(
    modelChoices('openai', { mode: 'legacy', models: [], directory }).map((m) => m.model),
    ['gpt-alpha', 'gpt-next', 'gpt-solo-20261202'],
  );
  assert.deepEqual(directory.ids, ids);
  assert.deepEqual(modelShortlist(['claude-x-20261202', 'claude-x', 'claude-y-20260401']), [
    'claude-x',
    'claude-y-20260401',
  ]);
});
test('OpenAI discovery uses created order before taking 12 distinct general-purpose models', async () => {
  const data = Array.from({ length: 16 }, (_, i) => ({ id: 'gpt-chat-' + i, created: i + 1 }));
  data.push(
    { id: 'gpt-chat-15-2026-12-10', created: 20 },
    { id: 'gpt-newest-healthcare', created: 21 },
  );
  const directory = await discoverModels('openai', {}, async () => Response.json({ data }));
  assert.ok(directory);
  assert.ok(!directory.ids.includes('gpt-newest-healthcare'));
  assert.deepEqual(
    modelChoices('openai', { mode: 'legacy', models: [], directory }).map((m) => m.model),
    Array.from({ length: 12 }, (_, i) => 'gpt-chat-' + (15 - i)),
  );
});
test('Gemini sorts named versions numerically before undated aliases', async () => {
  const models = [
    'gemini-flash-latest',
    'gemini-3.9-pro',
    'gemini-3.10-pro',
    'gemini-5-robotics-er',
    'gemini-4-flash',
  ].map((name) => ({ name: 'models/' + name, supportedGenerationMethods: ['generateContent'] }));
  const directory = await discoverModels('gemini', {}, async () => Response.json({ models }));
  assert.deepEqual(directory?.ids, [
    'gemini-4-flash',
    'gemini-3.10-pro',
    'gemini-3.9-pro',
    'gemini-flash-latest',
  ]);
});
test('OpenRouter requires text output when modalities are given', async () => {
  const data = ['audio', 'text'].map((output) => ({
    id: 'publisher/model-' + (output === 'text' ? 'a' : 'b'),
    architecture: { output_modalities: [output] },
    supported_parameters: ['tools'],
  }));
  const directory = await discoverModels('openrouter', {}, async () => Response.json({ data }));
  assert.deepEqual(directory?.ids, ['publisher/model-a']);
});
test('shared tools cap after qualification, using discovery order and retaining exact variants', () => {
  const ids = Array.from({ length: 15 }, (_, i) => 'vendor/chat-' + i);
  const catalog = fixtureCatalog(
    ...['vendor/medical-pro', ...ids].map((model) => ({ provider: 'openrouter' as const, model })),
  );
  const ranked = [...ids].reverse();
  const directory = {
    provider: 'openrouter' as const,
    ids: [
      ...Array.from({ length: 15 }, (_, i) => 'vendor/unverified-' + i),
      'vendor/medical-pro',
      ...ranked,
    ],
  };
  assert.deepEqual(
    modelChoices('openrouter', { ...catalog, directory }).map((m) => m.model),
    ranked.slice(0, 12),
  );
  assert.deepEqual(
    modelChoices('openrouter', catalog).map((m) => m.model),
    ids.slice(0, 12),
  );
});
