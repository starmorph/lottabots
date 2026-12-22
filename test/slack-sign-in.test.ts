import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { slackConfig, type SlackConfig } from '../src/slack/config.ts';
import { SlackRepository } from '../src/slack/repository.ts';
import { createServer } from 'node:http';
import {
  SLACK_SIGN_IN_CALLBACK_PATH,
  parseSlackSignInStart,
  SlackSignIn,
  SlackSignInError,
} from '../src/slack/sign-in.ts';
import { slackSettingsRoute } from '../src/http/slack.ts';
import type { SlackService } from '../src/slack/service.ts';
import { parseSlackSettings, slackSignInFailure } from '../shared/contracts/slack.ts';
import { testTenancy } from './helpers/model-database.ts';

const origin = 'https://bots.example.test';
const config: SlackConfig = {
  signingSecret: 'fixture-signing-secret',
  appId: 'A123',
  teamId: 'T123',
  botUserId: 'U999',
  botToken: 'xoxb-fixture-token',
  signIn: { clientId: '1234.5678', clientSecret: 'fixturesecret0123456789' },
};
const { publicKey, privateKey } = await generateKeyPair('RS256');
const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: 'RS256' }] });

type Claims = { team?: string; user?: string; aud?: string; iss?: string; nonce?: string };
async function idToken(nonce: string, claims: Claims = {}) {
  return new SignJWT({
    nonce: claims.nonce ?? nonce,
    'https://slack.com/team_id': claims.team ?? 'T123',
    'https://slack.com/user_id': claims.user ?? 'U123',
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(claims.iss ?? 'https://slack.com')
    .setAudience(claims.aud ?? '1234.5678')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

/** A Slack token endpoint that signs whatever identity the next sign-in should return. */
function slack() {
  const requests: URLSearchParams[] = [];
  let next: { claims?: Claims; reject?: string } = {};
  let nonce = '';
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://slack.com/api/openid.connect.token');
    assert.equal(
      new Headers(init?.headers).get('content-type'),
      'application/x-www-form-urlencoded',
    );
    requests.push(new URLSearchParams(String(init?.body)));
    if (next.reject) return Response.json({ ok: false, error: next.reject });
    return Response.json({
      ok: true,
      access_token: 'xoxp-x',
      id_token: await idToken(nonce, next.claims),
    });
  };
  return {
    requests,
    fetchImpl,
    /** Signs the next ID token for a flow started outside `begin`. */
    expect(authorizationUrl: string) {
      next = {};
      nonce = new URL(authorizationUrl).searchParams.get('nonce') ?? '';
    },
    /** Starts a sign-in and returns its callback URL builder. */
    async begin(
      signIn: SlackSignIn,
      session: Parameters<SlackSignIn['begin']>[0],
      value: typeof next = {},
    ) {
      next = value;
      const url = new URL((await signIn.begin(session)).authorizationUrl);
      nonce = url.searchParams.get('nonce') ?? '';
      const state = url.searchParams.get('state') ?? '';
      return {
        url,
        callback: (params: Record<string, string> = { code: 'slack-code' }) =>
          `${origin}${SLACK_SIGN_IN_CALLBACK_PATH}?${new URLSearchParams({ state, ...params })}`,
      };
    },
  };
}
const reason = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SlackSignInError) return error.reason;
    throw error;
  }
  return 'linked';
};

test('Connect with Slack links the identity Slack confirms, only for the session that started it', async (t) => {
  const f = await testTenancy(t, { legacyStarters: false });
  const repository = new SlackRepository(f.tenancy);
  const fake = slack();
  const signIn = new SlackSignIn(repository, config, origin, { fetchImpl: fake.fetchImpl, keys });
  const sessionA = { ...f.a, id: 'session-a' },
    sessionB = { ...f.b, id: 'session-b' };

  const first = await fake.begin(signIn, sessionA);
  assert.equal(first.url.origin + first.url.pathname, 'https://slack.com/openid/connect/authorize');
  assert.equal(first.url.searchParams.get('scope'), 'openid', 'only who the person is');
  assert.equal(first.url.searchParams.get('client_id'), '1234.5678');
  assert.equal(first.url.searchParams.get('team'), 'T123');
  assert.equal(
    first.url.searchParams.get('redirect_uri'),
    `${origin}${SLACK_SIGN_IN_CALLBACK_PATH}`,
  );
  assert.equal(first.url.searchParams.has('client_secret'), false);

  assert.equal(
    await reason(signIn.complete(sessionB, first.callback())),
    'expired',
    'other session',
  );
  assert.equal(await reason(signIn.complete(sessionA, first.callback())), 'expired', 'consumed');
  const otherBrowser = await fake.begin(signIn, sessionA);
  assert.equal(
    await reason(
      signIn.complete({ ...f.a, id: 'session-a-other-browser' }, otherBrowser.callback()),
    ),
    'expired',
    'the same person in another session cannot finish it either',
  );
  assert.equal(fake.requests.length, 0, 'a refused callback never exchanges the code');
  assert.equal(await repository.account(f.a), null);

  const linked = await fake.begin(signIn, sessionA);
  assert.equal(await reason(signIn.complete(sessionA, linked.callback())), 'linked');
  const account = await repository.account(f.a);
  assert.equal(account?.slack_user_id, 'U123');
  assert.equal(account?.team_id, 'T123');
  const exchange = fake.requests.at(-1);
  assert.equal(exchange?.get('client_secret'), 'fixturesecret0123456789');
  assert.equal(exchange?.get('redirect_uri'), `${origin}${SLACK_SIGN_IN_CALLBACK_PATH}`);
  assert.equal(exchange?.get('grant_type'), 'authorization_code');
  assert.equal(await reason(signIn.complete(sessionA, linked.callback())), 'expired', 'no replay');
  assert.equal(await reason(signIn.begin(sessionA)), 'already_linked');

  // The same Slack person cannot be linked to a second LottaBots account.
  const taken = await fake.begin(signIn, sessionB);
  assert.equal(await reason(signIn.complete(sessionB, taken.callback())), 'in_use');
  assert.equal(await repository.account(f.b), null);
});

test('Connect with Slack refuses cancelled, foreign, forged and rejected sign-ins with fixed reasons', async (t) => {
  const f = await testTenancy(t, { legacyStarters: false });
  const repository = new SlackRepository(f.tenancy);
  const fake = slack();
  const signIn = new SlackSignIn(repository, config, origin, { fetchImpl: fake.fetchImpl, keys });
  const session = { ...f.a, id: 'session-a' };
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => warnings.push(line));
  const attempt = async (
    value: Parameters<ReturnType<typeof slack>['begin']>[2],
    params?: Record<string, string>,
  ) => {
    const flow = await fake.begin(signIn, session, value);
    return reason(signIn.complete(session, flow.callback(params)));
  };

  assert.equal(await attempt({}, { error: 'access_denied' }), 'denied');
  assert.equal(await attempt({ claims: { team: 'TOTHER' } }), 'wrong_workspace');
  assert.equal(await attempt({ claims: { nonce: 'replayed' } }), 'failed');
  assert.equal(await attempt({ claims: { aud: '9999.1' } }), 'failed');
  assert.equal(await attempt({ claims: { iss: 'https://evil.test' } }), 'failed');
  assert.equal(await attempt({ claims: { user: 'not-a-slack-id' } }), 'failed');
  assert.equal(await attempt({ reject: 'invalid_code' }), 'failed');
  assert.equal(await attempt({}, { code: 'bad code' }), 'failed');
  assert.equal(await repository.account(f.a), null, 'nothing was linked');
  assert.ok(warnings.includes('Slack sign-in token exchange rejected: invalid_code'));
  assert.ok(warnings.every((line) => !line.includes('fixturesecret') && !line.includes('xoxp')));

  // A token signed by anyone but Slack is rejected even with the right claims.
  const { privateKey: forger } = await generateKeyPair('RS256');
  const forged = new SlackSignIn(repository, config, origin, {
    keys,
    fetchImpl: async (_input, init) => {
      const nonce = new URLSearchParams(String(init?.body)).get('code') ?? '';
      const token = await new SignJWT({
        nonce,
        'https://slack.com/team_id': 'T123',
        'https://slack.com/user_id': 'U123',
      })
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuer('https://slack.com')
        .setAudience('1234.5678')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(forger);
      return Response.json({ ok: true, id_token: token });
    },
  });
  const url = new URL((await forged.begin(session)).authorizationUrl);
  const callback = `${origin}${SLACK_SIGN_IN_CALLBACK_PATH}?${new URLSearchParams({
    state: url.searchParams.get('state') ?? '',
    code: url.searchParams.get('nonce') ?? '',
  })}`;
  assert.equal(await reason(forged.complete(session, callback)), 'failed');
  assert.equal(await repository.account(f.a), null);

  const withoutSignIn = new SlackSignIn(repository, { ...config, signIn: undefined }, origin, {
    keys,
  });
  assert.equal(withoutSignIn.available, false);
  assert.equal(await reason(withoutSignIn.begin(session)), 'unavailable');
});

test('Sign in with Slack settings are optional, set together, and only advertised as a flag', () => {
  const env = {
    SLACK_SIGNING_SECRET: 'fixture-signing-secret',
    SLACK_APP_ID: 'A123',
    SLACK_TEAM_ID: 'T123',
    SLACK_BOT_USER_ID: 'U999',
    SLACK_BOT_TOKEN: 'xoxb-fixture-token',
  };
  assert.equal(slackConfig(env)?.signIn, undefined);
  assert.deepEqual(
    slackConfig({
      ...env,
      SLACK_CLIENT_ID: '1234.5678',
      SLACK_CLIENT_SECRET: 'fixturesecret0123456789',
    })?.signIn,
    { clientId: '1234.5678', clientSecret: 'fixturesecret0123456789' },
  );
  assert.throws(() => slackConfig({ ...env, SLACK_CLIENT_ID: '1234.5678' }), /together/);
  assert.throws(
    () => slackConfig({ ...env, SLACK_CLIENT_SECRET: 'fixturesecret0123456789' }),
    /together/,
  );
  const settings = {
    configured: true,
    linked: null,
    preferences: { version: 0, enabled: false, bots: [], defaultBotId: null, channels: [] },
    bots: [],
    deliveries: [],
  };
  assert.equal(parseSlackSettings({ ...settings, signIn: true }).signIn, true);
  assert.equal(parseSlackSettings({ ...settings, signIn: 'yes' }).signIn, undefined);
  assert.equal(slackSignInFailure('in_use'), 'in_use');
  assert.equal(slackSignInFailure('<script>'), 'failed', 'unknown reasons never reach the page');
});

test('the Slack manifest registers the sign-in callback and asks only for openid', () => {
  const manifest = spawnSync(process.execPath, ['scripts/slack-app-manifest.ts', origin], {
    encoding: 'utf8',
  });
  assert.equal(manifest.status, 0);
  const oauth: unknown = JSON.parse(manifest.stdout).oauth_config;
  assert.deepEqual(oauth, {
    redirect_urls: [`${origin}${SLACK_SIGN_IN_CALLBACK_PATH}`],
    scopes: {
      user: ['openid'],
      bot: [
        'app_mentions:read',
        'chat:write',
        'im:history',
        'channels:history',
        'groups:history',
        'users:read',
      ],
    },
  });
});

test('a sign-in started from the onboarding guide returns to the guide, with only fixed outcomes', async (t) => {
  const f = await testTenancy(t, { legacyStarters: false });
  const repository = new SlackRepository(f.tenancy);
  const fake = slack();
  const signIn = new SlackSignIn(repository, config, origin, { fetchImpl: fake.fetchImpl, keys });
  const session = { ...f.a, id: 'session-a' };
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', origin).pathname;
    void slackSettingsRoute(req, res, path, {} as SlackService, session, signIn, origin);
  });
  server.listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const local = `http://127.0.0.1:${address.port}`;
  const start = async (body: unknown) => {
    const response = await fetch(`${local}/api/slack/connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result: unknown = await response.json();
    return { status: response.status, result };
  };
  const callback = async (authorizationUrl: string, params: Record<string, string>) => {
    fake.expect(authorizationUrl);
    const state = new URL(authorizationUrl).searchParams.get('state') ?? '';
    const response = await fetch(
      `${local}${SLACK_SIGN_IN_CALLBACK_PATH}?${new URLSearchParams({ state, ...params })}`,
      { redirect: 'manual' },
    );
    assert.equal(response.status, 303);
    return response.headers.get('location');
  };
  const url = (value: unknown) => {
    assert.ok(value && typeof value === 'object' && 'authorizationUrl' in value);
    return String(value.authorizationUrl);
  };

  assert.equal((await start({ returnTo: 'elsewhere' })).status, 400);
  assert.equal((await start({ returnTo: 'onboarding', next: '/evil' })).status, 400);
  const denied = await start({ returnTo: 'onboarding' });
  assert.equal(denied.status, 201);
  assert.equal(
    await callback(url(denied.result), { error: 'access_denied' }),
    '/?onboarding=apps&slack=failed&slack_failure=denied',
  );
  assert.equal(
    await callback(url(denied.result), { code: 'slack-code' }),
    '/?slack=failed&slack_failure=expired',
    'an unknown flow falls back to Connections',
  );
  const fromConnections = await start({});
  const linked = await start({ returnTo: 'onboarding' });
  assert.equal(
    await callback(url(linked.result), { code: 'slack-code' }),
    '/?onboarding=apps&slack=linked',
  );
  assert.equal((await repository.account(f.a))?.slack_user_id, 'U123');
  assert.equal(
    await callback(url(fromConnections.result), { code: 'slack-code' }),
    '/?slack=failed&slack_failure=already_linked',
    'Connections flows still return to Connections',
  );
  assert.deepEqual(parseSlackSignInStart(undefined), { returnTo: 'connections' });
  assert.deepEqual(parseSlackSignInStart({}), { returnTo: 'connections' });
  assert.throws(() => parseSlackSignInStart([]), SlackSignInError);
});
