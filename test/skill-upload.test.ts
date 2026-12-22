import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { uploadSkill } from '../src/skills/upload.ts';
import { botResourceRoutes } from '../src/http/bot-resources.ts';

async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_skill_upload_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const bot = await store.createBot({ name: 'Reviewer', instructions: 'Review.' }, 'reviewer');
  const lab = await Lab.open(
    store,
    {
      agentConfigured: true,
      seconds: 600,
      publicUrl: 'https://example.test',
      port: 0,
      bridgeSecret: 'b'.repeat(40),
    },
    { dispatch: async () => 'run', terminate: async () => {} },
  );
  t.after(async () => {
    if (!store.closed) await lab.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return { store, lab, bot };
}

const b64 = (text: string) => Buffer.from(text).toString('base64');
const skillMd = (body = 'Check every claim.', name = 'aeo-review') =>
  b64(`---\nname: ${name}\ndescription: Review AEO articles\n---\n${body}`);

test('uploads a skill folder idempotently with its reference files', async (t) => {
  const { store, lab, bot } = await fixture(t);
  const input = {
    files: { 'SKILL.md': skillMd(), 'references/sources.md': b64('render.com/docs') },
    expectedSha256: null,
  };
  const result = await uploadSkill(lab, bot.id, input, 'user:first');
  assert.equal(result.skill.name, 'aeo-review');
  assert.equal(result.skill.source, 'upload');
  assert.equal(result.replaced, false);
  assert.deepEqual(await uploadSkill(lab, bot.id, input, 'user:first'), result);
  await assert.rejects(
    uploadSkill(lab, bot.id, { ...input, files: { 'SKILL.md': skillMd('Other') } }, 'user:first'),
    /Request ID input changed/,
  );
  const installed = (await store.skills(bot.id, true)).find(({ name }) => name === 'aeo-review');
  assert.deepEqual(Object.keys(installed?.files ?? {}).sort(), [
    'SKILL.md',
    'references/sources.md',
  ]);
});

test('replacing a custom skill requires its current version and replaces every file', async (t) => {
  const { store, lab, bot } = await fixture(t);
  const first = await uploadSkill(
    lab,
    bot.id,
    {
      files: { 'SKILL.md': skillMd(), 'references/old.md': b64('old') },
      expectedSha256: null,
    },
    'user:first',
  );
  const replacement = { 'SKILL.md': skillMd('Check every claim twice.') };
  await assert.rejects(
    uploadSkill(lab, bot.id, { files: replacement, expectedSha256: null }, 'user:blind'),
    (error: unknown) =>
      error instanceof Error &&
      /already installed/.test(error.message) &&
      (error as Error & { code?: string }).code === 'skill_version_conflict',
  );
  await assert.rejects(
    uploadSkill(lab, bot.id, { files: replacement, expectedSha256: 'a'.repeat(64) }, 'user:stale'),
    /changed/,
  );
  const result = await uploadSkill(
    lab,
    bot.id,
    { files: replacement, expectedSha256: first.skill.sha256 },
    'user:replace',
  );
  assert.equal(result.replaced, true);
  const installed = (await store.skills(bot.id, true)).find(({ name }) => name === 'aeo-review');
  assert.deepEqual(Object.keys(installed?.files ?? {}), ['SKILL.md']);
  assert.equal(installed?.sha256, result.skill.sha256);
});

test('rejects invalid, bundled, oversized and busy uploads without writing', async (t) => {
  const { store, lab, bot } = await fixture(t);
  const bundled = (await store.skills(bot.id)).find((skill) => skill.bundled);
  assert.ok(bundled, 'fixture has a bundled skill');
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ files: { 'README.md': b64('x') }, expectedSha256: null }, /SKILL\.md/],
    [{ files: { 'SKILL.md': b64('no frontmatter') }, expectedSha256: null }, /frontmatter/],
    [{ files: { 'SKILL.md': skillMd('x', 'bad name!') }, expectedSha256: null }, /name/],
    [{ files: { 'SKILL.md': skillMd(), '../escape.md': b64('x') }, expectedSha256: null }, /file/],
    [{ files: { 'SKILL.md': skillMd('x', bundled.name) }, expectedSha256: null }, /bundled/],
    [
      {
        files: { 'SKILL.md': skillMd(), 'big.bin': b64('x'.repeat(5_000_001)) },
        expectedSha256: null,
      },
      /limit/,
    ],
    [{ files: { 'SKILL.md': skillMd() }, expectedSha256: null, extra: 1 }, /Unsupported fields/],
  ];
  for (const [input, pattern] of cases)
    await assert.rejects(uploadSkill(lab, bot.id, input, `user:${randomUUID()}`), pattern);
  const busy = { store, desktop: () => ({ skillBusy: true }) };
  await assert.rejects(
    uploadSkill(busy, bot.id, { files: { 'SKILL.md': skillMd() }, expectedSha256: null }, 'user:b'),
    /active command/,
  );
  assert.equal((await store.skills(bot.id)).filter((skill) => !skill.bundled).length, 0);
});

test('the bot skill upload route scopes the request ID to the user', async (t) => {
  const { store, lab, bot } = await fixture(t);
  let status = 0,
    body = '';
  const res = {
    headersSent: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    setHeader() {},
    end(chunk?: string) {
      body = chunk ?? '';
    },
  } as unknown as ServerResponse;
  const handled = await botResourceRoutes(
    {
      lab,
      store,
      owned: (fn) => Promise.resolve(fn()),
      requestData: async () => ({
        requestId: 'route-1',
        files: { 'SKILL.md': skillMd() },
        expectedSha256: null,
      }),
    },
    { method: 'POST' } as IncomingMessage,
    res,
    `/api/bots/${bot.id}/skills/upload`,
  );
  assert.equal(handled, true);
  assert.equal(status, 200);
  assert.equal(JSON.parse(body).skill.name, 'aeo-review');
  const [operation] = await store.query<{ id: string }>(
    'SELECT id FROM workspace_operations WHERE bot_id=$1',
    [bot.id],
  );
  assert.equal(operation?.id, 'user:route-1');
});
