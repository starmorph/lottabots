import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { spawnSync } from 'node:child_process';
import { slackFailureReason, slackTransport } from '../src/slack/transport.ts';
import { slackProfileImage } from '../src/slack/profile-photo.ts';
import { SlackPeoplePhotos } from '../src/slack/people-photos.ts';
import { SlackRepository } from '../src/slack/repository.ts';
import { assignCompanyMembership, revokeCompanyMembership } from '../src/tenancy/companies.ts';
import { testTenancy } from './helpers/model-database.ts';
import { personPhotoPath, personPhotoUrl } from '../shared/contracts/person-photo.ts';
import { parsePerson } from '../web/features/multiplayer/validation.ts';
import { peoplePhotoRoute } from '../src/http/people-photo.ts';
import { createServer } from 'node:http';
import { once } from 'node:events';

const config = {
  signingSecret: 'fixture-signing-secret',
  appId: 'A123',
  teamId: 'T123',
  botUserId: 'U999',
  botToken: 'xoxb-fixture-token',
};
const user = {
  id: 'U123',
  team_id: 'T123',
  deleted: false,
  is_bot: false,
  profile: {
    is_custom_image: true,
    image_192: 'https://avatars.slack-edge.com/2026-11-19/photo_192.png',
  },
};
const png = await sharp({ create: { width: 24, height: 40, channels: 3, background: '#586174' } })
  .png()
  .toBuffer();
const jpeg = await sharp(png).resize(192, 192).jpeg().toBuffer();

test('Slack photos verify installation and exact identity, use users.info and strip metadata without sending credentials to the CDN', async () => {
  const calls: Array<{ url: string; options?: RequestInit }> = [];
  const transport = slackTransport(config, async (input, options) => {
    const url = String(input);
    calls.push({ url, options });
    if (url.endsWith('/auth.test'))
      return Response.json({ ok: true, team_id: 'T123', user_id: 'U999', bot_id: 'B123' });
    if (url.includes('/users.info')) return Response.json({ ok: true, user });
    return new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } });
  });
  const photo = await transport.photo('U123');
  assert.ok(photo);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, 'https://slack.com/api/users.info?user=U123');
  assert.equal(calls[1].options?.method, 'GET');
  assert.equal(
    new Headers(calls[1].options?.headers).get('authorization'),
    `Bearer ${config.botToken}`,
  );
  assert.equal(new Headers(calls[2].options?.headers).has('authorization'), false);
  assert.equal(calls[2].options?.redirect, 'error');
  const metadata = await sharp(photo).metadata();
  assert.equal(metadata.format, 'jpeg');
  assert.equal(metadata.width, 192);
  assert.equal(metadata.height, 192);
  assert.equal(metadata.exif, undefined);
  const wrong = slackTransport(config, async () =>
    Response.json({ ok: true, team_id: 'TOTHER', user_id: 'U999', bot_id: 'B123' }),
  );
  await assert.rejects(wrong.photo('U123'), /installation identity mismatch/);
  assert.equal(await wrong.photo('U123').catch(slackFailureReason), 'identity_mismatch');
  const unscoped = slackTransport(config, async (input) =>
    String(input).endsWith('/auth.test')
      ? Response.json({ ok: true, team_id: 'T123', user_id: 'U999', bot_id: 'B123' })
      : Response.json({ ok: false, error: 'missing_scope', needed: 'users:read' }),
  );
  assert.equal(await unscoped.photo('U123').catch(slackFailureReason), 'missing_scope');
});

test('a photo that falls back to initials logs only a fixed reason', async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => warnings.push(line));
  const download = async () => new Response(new Uint8Array(png));
  assert.equal(
    await slackProfileImage({ ...user, team_id: 'E999' }, 'U123', 'T123', download),
    null,
  );
  assert.equal(
    await slackProfileImage(
      { ...user, profile: { ...user.profile, is_custom_image: false } },
      'U123',
      'T123',
      download,
    ),
    null,
  );
  assert.deepEqual(warnings, [
    'Slack photo unavailable: team_mismatch',
    'Slack photo unavailable: no_custom_image',
  ]);
});

test('default, deleted, mismatched and unsafe Slack photos fall back without downloading; non-raster and oversized bodies are rejected', async () => {
  let calls = 0;
  const download: typeof fetch = async () => {
    calls++;
    return new Response(new Uint8Array(png));
  };
  for (const value of [
    { ...user, id: 'UOTHER' },
    { ...user, team_id: 'TOTHER' },
    { ...user, deleted: true },
    { ...user, is_bot: true },
    { ...user, profile: { ...user.profile, is_custom_image: false } },
    null,
  ]) {
    assert.equal(await slackProfileImage(value, 'U123', 'T123', download), null);
  }
  for (const url of [
    'http://avatars.slack-edge.com/photo.png',
    'https://avatars.slack-edge.com.evil.test/p',
    'https://127.0.0.1/p',
    'https://avatars.slack-edge.com:8443/p',
    'https://secret@avatars.slack-edge.com/p',
    'data:image/png;base64,AA',
    'https://evil.test/p',
  ]) {
    assert.equal(
      await slackProfileImage(
        { ...user, profile: { ...user.profile, image_192: url } },
        'U123',
        'T123',
        download,
      ),
      null,
    );
  }
  assert.equal(calls, 0);
  assert.equal(
    await slackProfileImage(
      user,
      'U123',
      'T123',
      async () => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    ),
    null,
  );
  await assert.rejects(
    slackProfileImage(user, 'U123', 'T123', async () => new Response(new Uint8Array(1_000_001))),
    /too large/,
  );
});

async function fixture(t: import('node:test').TestContext) {
  const f = await testTenancy(t, { legacyStarters: false });
  for (const scope of [f.a, f.b])
    await assignCompanyMembership(f.adminUrl, {
      schema: f.schema,
      ...scope,
      companyId: 'acme',
      companyName: 'Acme',
    });
  const repository = new SlackRepository(f.tenancy);
  const link = async () => {
    const code = await repository.beginLink(f.a);
    await repository.finishLink({
      id: 'link-photo',
      teamId: 'T123',
      userId: 'U123',
      channelId: 'D123',
      ts: '1.1',
      threadTs: '1.1',
      direct: true,
      mention: false,
      text: `link ${code.code}`,
    });
  };
  await link();
  return { ...f, repository, link };
}
function photoVersion(url: string | undefined) {
  assert.ok(url);
  const parsed = new URL(url, 'http://local');
  return parsed.pathname.split('/').at(-1)!;
}

test('company photos use only verified links, cache reads, refresh, and fence unlink/relink and company revocation', async (t) => {
  const f = await fixture(t);
  let calls = 0,
    now = 1_000_000;
  const photos = new SlackPeoplePhotos(
    f.tenancy,
    config,
    async (id) => {
      assert.equal(id, 'U123');
      calls++;
      return jpeg;
    },
    () => now,
  );
  const people = await photos.people(f.b),
    person = people.find((p) => p.id === f.a.userId);
  assert.ok(person?.photoUrl);
  assert.equal(await photos.selfUrl(f.a), person.photoUrl);
  assert.equal(await photos.selfUrl(f.b), null);
  assert.equal(calls, 0, 'listing never calls Slack');
  assert.equal(
    people.find((p) => p.id === f.b.userId)?.photoUrl,
    undefined,
    'unlinked people retain initials',
  );
  assert.doesNotMatch(JSON.stringify(people), /U123|T123|xoxb|avatars.slack/);
  const version = photoVersion(person.photoUrl);
  assert.ok(await photos.photo(f.b, f.a.userId, version));
  assert.ok(await photos.photo(f.b, f.a.userId, version));
  assert.equal(calls, 1);
  now += 300_001;
  assert.notEqual(
    (await photos.people(f.b)).find((p) => p.id === f.a.userId)?.photoUrl,
    person.photoUrl,
  );
  assert.ok(await photos.photo(f.b, f.a.userId, version));
  assert.equal(calls, 2);
  await f.repository.unlink(f.a);
  assert.equal(
    await photos.photo(f.b, f.a.userId, version),
    null,
    'cached bytes do not bypass unlink',
  );
  assert.equal((await photos.people(f.b)).find((p) => p.id === f.a.userId)?.photoUrl, undefined);
  await f.link();
  const newVersion = photoVersion(
    (await photos.people(f.b)).find((p) => p.id === f.a.userId)?.photoUrl,
  );
  assert.notEqual(newVersion, version);
  assert.equal(await photos.photo(f.b, f.a.userId, version), null);
  assert.ok(await photos.photo(f.b, f.a.userId, newVersion));
  await revokeCompanyMembership(f.adminUrl, { schema: f.schema, ...f.b });
  assert.equal(await photos.photo(f.b, f.a.userId, newVersion), null);
  assert.deepEqual(await photos.people(f.b), []);
  await revokeCompanyMembership(f.adminUrl, { schema: f.schema, ...f.a });
  assert.ok(await photos.selfUrl(f.a), 'own sidebar photo is independent of company membership');
  assert.ok(await photos.photo(f.a, f.a.userId, newVersion));
  await f.repository.unlink(f.a);
  assert.equal(await photos.selfUrl(f.a), null);
  assert.equal(await photos.photo(f.a, f.a.userId, newVersion), null);
  const disabled = new SlackPeoplePhotos(f.tenancy, undefined);
  assert.equal(await disabled.selfUrl(f.a), null);
});

test('a pending photo is coalesced and cannot return after unlink; missing scopes cause bounded fallback', async (t) => {
  const f = await fixture(t);
  let finish: (value: Buffer) => void = () => {};
  let began: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  let calls = 0;
  const photos = new SlackPeoplePhotos(f.tenancy, config, async () => {
    calls++;
    began();
    return new Promise<Buffer>((resolve) => {
      finish = resolve;
    });
  });
  const version = photoVersion(
    (await photos.people(f.b)).find((p) => p.id === f.a.userId)?.photoUrl,
  );
  const first = photos.photo(f.b, f.a.userId, version);
  await started;
  const second = photos.photo(f.b, f.a.userId, version);
  await f.repository.unlink(f.a);
  finish(jpeg);
  assert.equal(await first, null);
  assert.equal(await second, null);
  assert.equal(calls, 1);
  await f.link();
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => warnings.push(line));
  let now = 0,
    failures = 0;
  const unavailable = new SlackPeoplePhotos(
    f.tenancy,
    config,
    async () => {
      failures++;
      throw new Error('missing_scope with secret');
    },
    () => now,
  );
  const current = photoVersion(
    (await unavailable.people(f.b)).find((p) => p.id === f.a.userId)?.photoUrl,
  );
  assert.equal(await unavailable.photo(f.b, f.a.userId, current), null);
  assert.equal(await unavailable.photo(f.b, f.a.userId, current), null);
  assert.equal(failures, 1);
  assert.deepEqual(
    warnings,
    ['Slack photo lookup failed: request_failed'],
    'a lookup failure is logged once, without the error message',
  );
  now = 300_001;
  assert.equal(await unavailable.photo(f.b, f.a.userId, current), null);
  assert.equal(failures, 2);
  await assignCompanyMembership(f.adminUrl, {
    schema: f.schema,
    ...f.a,
    companyId: 'other',
    companyName: 'Other',
  });
  assert.equal(await unavailable.photo(f.b, f.a.userId, current), null);
});

test('person photo contracts accept only that person’s authenticated resource and manifest requests users:read without email access', () => {
  const path = `${personPhotoPath('a/b', 'a'.repeat(64))}?refresh=123`;
  assert.equal(personPhotoUrl(path, 'a/b'), path);
  for (const value of [
    path.replace('a%2Fb', 'other'),
    path.replace('?refresh=123', '?token=secret'),
    'https://evil.test/photo',
    'data:image/png,AA',
    '//evil.test/photo',
  ]) {
    assert.equal(personPhotoUrl(value, 'a/b'), undefined);
    assert.equal(parsePerson({ id: 'a/b', label: 'Person', photoUrl: value }).photoUrl, undefined);
  }
  assert.deepEqual(parsePerson({ id: 'a/b', label: 'Person', photoUrl: path }), {
    id: 'a/b',
    label: 'Person',
    photoUrl: path,
  });
  const manifest = spawnSync(
    process.execPath,
    ['scripts/slack-app-manifest.ts', 'https://bots.example.test'],
    { encoding: 'utf8' },
  );
  assert.equal(manifest.status, 0);
  const result: unknown = JSON.parse(manifest.stdout);
  assert.ok(result && typeof result === 'object');
  assert.match(manifest.stdout, /"users:read"/);
  assert.doesNotMatch(manifest.stdout, /users:read.email/);
});

test('photo HTTP route uses authenticated scope, disables caching and hides provider failures', async (t) => {
  const scope = { userId: 'viewer', workspaceId: 'workspace', authorizationVersion: 1 };
  let fail = false,
    calls = 0;
  const server = createServer((req, res) => {
    void peoplePhotoRoute(req, res, new URL(req.url!, 'http://local').pathname, scope, {
      selfUrl: async (s) => {
        assert.deepEqual(s, scope);
        return `${personPhotoPath(s.userId, 'b'.repeat(64))}?refresh=1`;
      },
      photo: async (s, id, version) => {
        calls++;
        assert.deepEqual(s, scope);
        assert.equal(id, 'person');
        assert.equal(version, 'a'.repeat(64));
        if (fail) throw new Error('private credential');
        return jpeg;
      },
    }).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}${personPhotoPath('person', 'a'.repeat(64))}`;
  const self = await fetch(new URL('/api/account/photo', url));
  assert.equal(self.status, 200);
  assert.equal(self.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await self.json(), {
    photoUrl: `${personPhotoPath(scope.userId, 'b'.repeat(64))}?refresh=1`,
  });
  assert.equal((await fetch(new URL('/api/account/photo', url), { method: 'POST' })).status, 405);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpeg);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  assert.equal(calls, 1);
  fail = true;
  const unavailable = await fetch(url);
  assert.equal(unavailable.status, 404);
  assert.equal(await unavailable.text(), '');
});
