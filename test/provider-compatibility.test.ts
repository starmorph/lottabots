import { keySubmission } from '../src/installation/key-submission.ts';
import { encryptProviderKey } from '../web/lib/key-submission.ts';
import { configuredVault } from '../src/vault/cipher.ts';
import { createModelCredentials } from '../src/providers/credentials.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { parseDirectory } from '../shared/contracts/model-directory.ts';
import { modelChoices } from '../shared/contracts/model-choices.ts';
import { qualifiedSelection } from '../src/providers/catalog.ts';
import { exerciseTools, toolRoute } from '../src/providers/compatibility.ts';
import { pollCheck } from '../src/installation/connection-check.ts';
import { testProviderConnection } from '../src/providers/connection-test.ts';
import { syncProvider } from '../web/lib/provider-sync.ts';
import { randomUUID } from 'node:crypto';

const model = 'acme/chat',
  provider = 'openrouter',
  upstream = 'acme/fast';
const check = {
  nonce: randomUUID(),
  runId: 'trn-test',
  provider,
  deadline: Date.now() + 100000,
  workflowId: 'wfl-test',
  workspaceId: 'tea-test',
};
const response = {
  provider,
  nonce: check.nonce,
  status: 'verified',
  directory: { provider, ids: [model] },
};
const client = (result: unknown) => ({
  slug: 'bots',
  api: async () => Response.json({ id: check.runId, status: 'completed', results: [result] }),
  read: (r: Response) => r.json(),
});
test('only explicit, matched checks unlock models, refresh preserves expiry and route', async () => {
  const proof = { ...response, checkedModel: model, probeVersion: 1, upstream };
  const catalog = { mode: 'legacy' as const, models: [] };
  const selection = { provider, model } as const;
  const verified = await pollCheck(client(proof), { ...check, verifyModel: model });
  const directory = verified.directory!;
  assert.equal(
    qualifiedSelection(selection, { ...catalog, directory }).executionProfile?.upstream,
    upstream,
  );
  assert.equal(modelChoices(provider, { ...catalog, directory }).length, 1);
  const listing = await pollCheck(client({ ...proof, directory }), check);
  assert.throws(() => qualifiedSelection(selection, { ...catalog, directory: listing.directory }));
  const refresh = await pollCheck(client(response), { ...check, saved: directory });
  assert.deepEqual(refresh.directory, directory);
  for (const bad of [
    response,
    { ...proof, upstream: undefined },
    { ...proof, nonce: 'wrong' },
    { ...proof, checkedModel: 'wrong' },
  ]) {
    const outcome = await pollCheck(client(bad), { ...check, verifyModel: model });
    assert.equal(outcome.directory, undefined);
  }
  const expired = parseDirectory({
    ...directory,
    checks: directory.checks!.map((c) => ({ ...c, qualifiedAt: new Date(0).toISOString() })),
  });
  assert.throws(() => qualifiedSelection(selection, { ...catalog, directory: expired }));
  assert.equal(modelChoices(provider, { ...catalog, directory: expired }).length, 0);
  assert.throws(() =>
    parseDirectory({ ...directory, checks: [...directory.checks!, ...directory.checks!] }),
  );
});
test('probe replays image and coding result without a tool executor', async () => {
  const profile = {
    version: 1,
    tools: 'shared-v1',
    adapterVersion: 1,
    coding: 'builtin-v1',
    search: 'brave-v1',
    qualificationId: 'a'.repeat(64),
  } as const;
  for (const id of ['gemini', 'openrouter']) {
    let count = 0;
    await exerciseTools(
      async ({ messages, tools }) => {
        const result = messages.at(-1)!.content[0];
        const name = ['computer', 'coding_agent', 'web_search'][count++];
        assert(tools.some((t) => t.name === name));
        let input: Record<string, unknown> = { action: 'screenshot' };
        if (count === 2) {
          assert(
            result.type === 'tool_result' &&
              Array.isArray(result.content) &&
              result.content[0].type === 'image',
          );
          const png = Buffer.from(result.content[0].source.data, 'base64');
          input = {
            prompt: inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)))[1] ? 'red' : 'blue',
          };
        }
        if (count === 3) {
          assert(result.type === 'tool_result');
          input = { query: result.content };
        }
        return {
          content: [{ type: 'tool_use', name, id: String(count), input }],
          stop_reason: 'tool_use',
        };
      },
      id,
      profile,
    );
    assert.equal(count, 3);
  }
  await assert.rejects(
    exerciseTools(async () => ({ content: [], stop_reason: 'end_turn' }), 'gemini', profile),
  );
});
test('route pin requires a matching available tool endpoint', async () => {
  const endpoint = { status: 0, tag: upstream, model_id: model, supported_parameters: ['tools'] };
  const routes = (endpoints: unknown[]) =>
    toolRoute(model, {}, async () => Response.json({ data: { endpoints } }));
  assert.equal(await routes([{ ...endpoint, status: 1, tag: 'down' }, endpoint]), upstream);
  await assert.rejects(
    routes([
      { ...endpoint, model_id: 'other' },
      { ...endpoint, supported_parameters: [] },
    ]),
  );
});
test('no prompt without confirmation and no key in the result', async () => {
  const secret = randomUUID();
  const result = await testProviderConnection(
    { ...check, verifyModel: model },
    {
      env: { OPENROUTER_API_KEY: secret },
      fetch: async (url) => {
        assert(String(url).includes('/models/user') || String(url).endsWith('/key'));
        return Response.json({ data: [{ id: model, supported_parameters: ['tools'] }] });
      },
    },
  );
  assert.equal(result.status, 'incompatible');
  assert(!JSON.stringify(result).includes(secret));
});
test('older workers never publish discovery as a paid compatibility result', async () => {
  const state = {
    provider: 'openrouter' as const,
    revision: 'r',
    status: 'idle' as const,
    canSwitch: true,
    commit: 'a',
    slug: 'bots',
  };
  let calls = 0;
  await assert.rejects(
    syncProvider(
      provider,
      state,
      async (input) => {
        calls++;
        assert.equal(input?.confirmed, true);
        return {
          ...state,
          target: provider,
          connection: 'verified',
          directory: { provider, ids: [model] },
        };
      },
      async () => {},
      true,
      model,
    ),
    /No test result/,
  );
  assert.equal(calls, 1);
});

test('a pending Render hostname disables vault access without exposing a fallback key', () => {
  const env = {
    RENDER: 'true',
    BOT_VAULT_ENABLED: 'true',
    BOT_VAULT_TLS_PIN: 'p'.repeat(32),
    BOT_VAULT_SECRET_ID: 's'.repeat(32),
  };
  assert.equal(configuredVault(env), null);
  assert(configuredVault({ ...env, BOT_VAULT_HOST: 'vault-generated' }));
  assert.throws(
    () =>
      createModelCredentials({
        env: {
          ...env,
          BOT_VAULT_WORKER_SECRET_ID: 'w'.repeat(32),
          MODEL_PROVIDER: 'gemini',
          GEMINI_API_KEY: 'fallback',
        },
      }),
    /Incomplete vault/,
  );
});

test('provider submission stays encrypted until the owner runtime and rejects replay, substitution and tampering', async () => {
  let time = 0;
  const submissions = keySubmission(() => time);
  const owner = { workspaceId: 'workspace', userId: 'owner', authorizationVersion: 1 };
  const value = 'synthetic-' + randomUUID();
  const seal = async () =>
    encryptProviderKey(value, await submissions.issue(owner, 'session', 'gemini', 'r'));
  const open = (token: string) => submissions.open(owner, 'session', 'gemini', 'r', token);
  const token = await seal();
  assert(!token.includes(value));
  assert((await open(token)) === value);
  await assert.rejects(open(token));
  await assert.rejects(submissions.open(owner, 'different', 'gemini', 'r', await seal()));
  await assert.rejects(submissions.open(owner, 'session', 'openrouter', 'r', await seal()));
  await assert.rejects(
    submissions.open({ ...owner, userId: 'other' }, 'session', 'gemini', 'r', await seal()),
  );
  await assert.rejects(submissions.open(owner, 'session', 'gemini', 'r2', await seal()));
  await assert.rejects(open((await seal()).slice(0, -5) + 'abcde'));
  const late = await seal();
  time += 60001;
  await assert.rejects(open(late));
});
