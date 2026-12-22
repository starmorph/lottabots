import test from 'node:test';
import assert from 'node:assert/strict';
import { secretSubmissions } from '../src/http/secret-submission.ts';
import { encryptSubmission } from '../web/lib/encrypt-submission.ts';
import { protectBotSecret } from '../web/lib/bot-secret.ts';
import { createSessionScope } from '../web/lib/session-scope.ts';

const session = {
  id: 'login',
  workspaceId: 'workspace',
  userId: 'owner',
  authorizationVersion: 3,
  expiresAt: Date.now() + 100000,
};
const vault = { id: 'a'.repeat(40), deferConnection: true };
const config = {
  requestId: 'operation',
  credential: {
    id: 'demo',
    domain: 'api.example.org',
    enabled: true,
    methods: ['GET'],
    paths: ['/test'],
    injection: { type: 'header', name: 'Authorization' },
  },
};
const secret = 'synthetic-' + crypto.randomUUID();

test('browser sends only metadata and one authenticated envelope for each secret write', async () => {
  const submit = secretSubmissions();
  for (const [area, action, fields, value] of [
    ['vault', 'save', vault, '🍋'.repeat(16384)],
    ['credentials', 'create', config, secret],
    ['credentials', 'update', config, secret],
  ] as const) {
    const paths: string[] = [];
    const scope = createSessionScope(
      { user: { id: 'owner', label: 'Owner' }, workspaceId: 'workspace', authorizationVersion: 3 },
      () => assert.fail(),
      async (path, init) => {
        assert.equal(typeof init?.body, 'string');
        const body = String(init?.body);
        assert(!body.includes(value));
        const input = JSON.parse(body);
        assert(!('value' in input));
        const route = String(path).split('/').at(-1)!;
        paths.push(route);
        const result = await submit(session, 'scout', area, route, input);
        if (route === 'challenge') return Response.json(result.challenge);
        assert.equal(input.encrypted.split('.').length, 5);
        assert.deepEqual(result.payload, { ...fields, value });
        await assert.rejects(submit(session, 'scout', area, route, input));
        return Response.json({ ok: true });
      },
    );
    const path = '/api/bots/scout/' + area;
    await scope.json(
      path + '/' + action,
      await protectBotSecret(scope, path, action, fields, value),
    );
    assert.deepEqual(paths, ['challenge', action]);
  }
});

test('one-use bot keys fail closed on tampering, expiry, replay and context changes', async () => {
  let time = 0;
  const submit = secretSubmissions(() => time);
  const prepare = async () => {
    const { challenge } = await submit(session, 'scout', 'vault', 'challenge', {
      action: 'save',
      ...vault,
    });
    return { ...vault, encrypted: await encryptSubmission(secret, challenge, 'bot-secret+jwe') };
  };
  for (const change of [
    { id: 'new' },
    { userId: 'other' },
    { workspaceId: 'other' },
    { authorizationVersion: 4 },
  ]) {
    const input = await prepare();
    await assert.rejects(submit({ ...session, ...change }, 'scout', 'vault', 'save', input));
    await assert.rejects(submit(session, 'scout', 'vault', 'save', input));
  }
  await assert.rejects(submit(session, 'maker', 'vault', 'save', await prepare()));
  for (const change of [{ id: 'b'.repeat(40) }, { deferConnection: false }]) {
    await assert.rejects(
      submit(session, 'scout', 'vault', 'save', { ...(await prepare()), ...change }),
    );
  }
  const tampered = await prepare();
  tampered.encrypted = tampered.encrypted.slice(0, -6) + 'AA';
  await assert.rejects(submit(session, 'scout', 'vault', 'save', tampered));
  const late = await prepare();
  time += 60001;
  await assert.rejects(submit(session, 'scout', 'vault', 'save', late));
  await assert.rejects(submit(session, 'scout', 'vault', 'save', { ...vault, value: secret }));
  await assert.rejects(
    submit(session, 'scout', 'vault', 'challenge', { ...vault, action: 'save', value: secret }),
  );
});

test('API access binds credential destination and operation while permitting metadata edits', async () => {
  const submit = secretSubmissions();
  const send = (route: string, input: Record<string, unknown>) =>
    submit(session, 'scout', 'credentials', route, input);
  const prepare = async () => {
    const { challenge } = await send('challenge', { ...config, action: 'create' });
    return { ...config, encrypted: await encryptSubmission(secret, challenge, 'bot-secret+jwe') };
  };
  for (const action of ['update', 'create'])
    await assert.rejects(send(action, { ...config, value: secret }));
  await assert.rejects(send('create', config));
  await assert.rejects(send('update', await prepare()));
  await assert.rejects(
    send('create', {
      ...(await prepare()),
      credential: { ...config.credential, domain: 'other.example.org' },
    }),
  );
  await assert.rejects(send('create', { ...(await prepare()), requestId: 'other' }));
  assert.deepEqual((await send('update', config)).payload, config);
});
