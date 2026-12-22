import { revokeMembership } from '../src/tenancy/admin.ts';
import { fixture } from './workflow-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { record } from '../shared/contracts/validation.ts';
import { teamClient } from '../src/installation/client.ts';
import { installerServer } from '../src/installation/private.ts';
import { issueTeamKey, teamIdentity } from '../src/identity/team-key.ts';
import { DEFAULT_MODELS } from '../shared/contracts/model-settings.ts';
import { hostedConfig } from '../src/hosted/config.ts';
import { listen, startHosted } from '../src/hosted.ts';
import { serverPort } from '../src/hosted/process.ts';
import { privateWriterConfig } from '../src/results/writer.ts';

const random = () => randomBytes(32).toString('hex');
test('the private writer only accepts single-label internal database hosts', () => {
  const env = { WRITER_PASSWORD: random(), RESULT_PRIVATE_HOST: 'dpg-abcdef123-a' };
  assert.equal(privateWriterConfig(env).user, 'bots_writer');
  for (const host of [
    'dpg-x.example.net',
    'db.example.org',
    '127.0.0.1',
    'dpg-local:1234',
    'dpg-x/path',
  ])
    assert.throws(() => privateWriterConfig({ ...env, RESULT_PRIVATE_HOST: host }));
});
test('fresh install, owner-only invites, atomic enrollment and revocation through the gateway', async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  const suffix = random().slice(0, 12),
    schema = 'setup_' + suffix,
    runtime = 'runtime_' + suffix,
    writer = 'writer_' + suffix;
  const settings = {
    url,
    schema,
    runtime,
    writer,
    code: random(),
    runtimePassword: random(),
    writerPassword: random(),
  };
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const secret = random();
  const service = installerServer(settings, secret);
  const host = 'localhost:' + (await listen(service, 0));
  const client = teamClient(host, secret);
  const frontend = createServer((_req, res) => res.end('test'));
  const port = await listen(frontend, 0);
  let app: Awaited<ReturnType<typeof startHosted>> | undefined;
  t.after(async () => {
    await app?.close();
    service.close();
    service.closeAllConnections();
    frontend.close();
    frontend.closeAllConnections();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.query('DROP ROLE IF EXISTS ' + runtime + ', ' + writer);
    await admin.end();
  });
  await assert.rejects(teamClient(host, random())({ action: 'status' }));
  const db = new URL(url);
  db.username = runtime;
  db.password = settings.runtimePassword;
  const origin = 'https://example.test';
  const config = hostedConfig({
    TEAM_KEYS: 'true',
    MULTI_USER: 'true',
    TEAM_SERVICE: host,
    TEAM_SECRET: secret,
    BRIDGE_SECRET: random(),
    DATABASE_URL: db.href,
    DATABASE_SCHEMA: schema,
    APP_URL: origin,
    EXECUTION_ENABLED: 'owner',
    RENDER_API_KEY: 'test',
    RENDER_WORKSPACE_ID: 'workspace',
    WORKFLOW_SLUG: 'bots',
    MODEL_PROVIDER: 'openai',
  });
  const { setup, render } = fixture();
  config.app.workflowSetup = setup;
  config.app.port = 0;
  const dispatches: string[] = [];
  const start = () =>
    startHosted(config, {
      host: '127.0.0.1',
      renderDeps: {
        dispatch: async (name) => {
          dispatches.push(name);
          return 'trn-test';
        },
        terminate: async () => {},
      },
      startFrontend: () => ({ port, close: async () => {} }),
    });
  // The status request can resolve after a termination signal.
  const interrupted = await start();
  await interrupted.close();
  await assert.rejects(interrupted.ready);
  app = await start();
  let base = 'http://127.0.0.1:' + serverPort(app.server);
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { origin, 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  for (let n = 0; n < 100 && !app.isReady(); n++) await wait(20);
  assert.equal((await request('/setup-health')).status, 200);
  assert.equal((await request('/healthz')).status, 503);
  assert.equal(record(await (await request('/api/auth/config')).json()).provider, 'openai');
  const key = issueTeamKey(),
    owner = {
      name: 'Lee',
      company: 'Team',
      code: settings.code,
      subject: teamIdentity(key).subject,
    };
  assert.equal(
    (await request('/api/setup', owner, { origin: 'https://other.example' })).status,
    403,
  );
  assert.equal((await request('/api/setup', { ...owner, code: random() })).status, 400);
  assert.deepEqual(await client({ action: 'status' }), { installed: false });
  assert.equal((await request('/api/setup', owner)).status, 200);
  await app.ready;
  assert.equal((await request('/healthz')).status, 200);
  assert.deepEqual(await client({ action: 'status' }), { installed: true });
  await assert.rejects(client({ ...owner, action: 'install' }));
  const login = async (password: string) => {
    const response = await request('/login', { password });
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie')!.split(';')[0];
    const profile = record(
      await (await request('/api/auth/session', undefined, { cookie })).json(),
    );
    const id = record(profile.user).id;
    return {
      headers: {
        cookie,
        'x-render-bots-session': encodeURIComponent(
          JSON.stringify([id, profile.workspaceId, profile.authorizationVersion]),
        ),
      },
      id,
      workspace: profile.workspaceId,
    };
  };
  const me = await login(key),
    path = '/api/team/invitations';
  const create = { action: 'create', label: 'Sam' };
  const details = async (headers: Record<string, string>) =>
    record(await (await request(path, undefined, headers)).json());
  assert.deepEqual(await details({ ...me.headers, 'x-forwarded-host': 'other.example' }), {
    owner: true,
    team: 'Team',
    members: [{ name: 'Lee', owner: true }],
    links: [],
    local: false,
    provider: 'openai',
    enabled: false,
    canManageTasks: true,
  });
  assert.equal((await request(path, create)).status, 401);
  assert.equal((await request(path, create, { cookie: me.headers.cookie })).status, 403);
  const rename = { action: 'rename', name: 'New team' };
  assert.equal((await request(path, rename, { cookie: me.headers.cookie })).status, 403);
  assert.equal((await request(path, { ...rename, name: '   ' }, me.headers)).status, 400);
  assert.equal((await request(path, rename, me.headers)).status, 200);
  assert.equal((await details(me.headers)).team, rename.name);
  const invite = async () => {
    const response = await request(path, create, me.headers);
    assert.equal(response.status, 201);
    const link = record(await response.json());
    assert.equal(typeof link.url, 'string');
    const linkUrl = new URL(String(link.url));
    assert.equal(linkUrl.origin, origin);
    assert.equal(linkUrl.search, '');
    assert.match(linkUrl.hash, /^#invite=[a-zA-Z0-9_-]{43}$/);
    return { id: link.id, invite: linkUrl.hash.slice(8) };
  };
  const link = await invite();
  const list = await (await request(path, undefined, me.headers)).text();
  assert.ok(list.includes('Sam') && !list.includes(link.invite));
  const join = (invite: string, password = issueTeamKey()) =>
    request('/api/auth/join', { name: 'Sam', invite, subject: teamIdentity(password).subject });
  assert.equal((await join(link.invite, key)).status, 400);
  const keys = [issueTeamKey(), issueTeamKey()];
  const responses = await Promise.all(keys.map((k) => join(link.invite, k)));
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
  const otherKey = keys[responses.findIndex((r) => r.status === 200)];
  const other = await login(otherKey);
  assert.notEqual(other.workspace, me.workspace);
  assert.equal(
    (await request(path, { ...rename, name: 'Unauthorized', scope: me }, other.headers)).status,
    403,
  );
  assert.equal((await details(me.headers)).team, rename.name);
  assert.deepEqual(await details(other.headers), { owner: false, links: [] });
  assert.deepEqual((await details(me.headers)).members, [
    { name: 'Lee', owner: true },
    { name: 'Sam', owner: false },
  ]);
  assert.equal((await request(path, { ...create, scope: me }, other.headers)).status, 403);
  assert.equal((await join(link.invite)).status, 400);
  const revoked = await invite();
  assert.equal((await request(path, { action: 'revoke', id: revoked.id }, me.headers)).status, 200);
  assert.equal((await join(revoked.invite)).status, 400);
  const expired = await invite();
  await admin.query('UPDATE ' + schema + '.team_links SET expires_at=now()');
  assert.equal((await join(expired.invite)).status, 400);
  const control = '/api/team/tasks',
    enable = { enabled: true, confirmed: true },
    disable = { enabled: false };
  const checkState = async (headers: Record<string, string>, enabled: boolean) => {
    const state = record(await (await request('/api/state', undefined, headers)).json());
    assert.equal(state.executionEnabled, enabled);
    assert.equal(state.agentConfigured, enabled);
    assert.ok(Array.isArray(state.bots));
    const id = record(state.bots[0]).id;
    assert.equal(typeof id, 'string');
    return '/api/bots/' + String(id) + '/tasks';
  };
  await checkState(me.headers, false);
  const tasks = await checkState(other.headers, false);
  async function memberStream() {
    const response = await fetch(base + tasks.replace(/tasks$/, 'progress'), {
      headers: { origin, ...other.headers },
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-workspace-events'), '1');
    assert.ok(response.body);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    async function frame() {
      while (!buffer.includes('\n\n')) {
        const chunk = await reader.read();
        assert.ok(!chunk.done, 'Stream closed before expected event');
        buffer += chunk.value;
      }
      const end = buffer.indexOf('\n\n');
      const event = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return event;
    }
    assert.match(await frame(), /^event: progress/);
    async function assertRevoked() {
      // Workspace shutdown can close the stream before the access event is flushed.
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += chunk.value;
      }
      assert.ok(buffer === '' || buffer === 'event: session-invalid\ndata: {}\n\n');
    }
    return { frame, reader, assertRevoked };
  }
  const submit = () =>
    request(
      tasks,
      { prompt: 'Test the team execution gate', requestId: 'team-task' },
      other.headers,
    );
  assert.equal((await submit()).status, 400);
  assert.equal((await request(control, enable, { cookie: me.headers.cookie })).status, 403);
  assert.equal(
    (await request(control, enable, { ...me.headers, origin: 'https://other.example' })).status,
    403,
  );
  assert.equal((await request(control, { enabled: true }, me.headers)).status, 400);
  assert.equal(
    (await request(control, { enabled: 'true', confirmed: true }, me.headers)).status,
    400,
  );
  assert.equal((await request(control, { ...enable, scope: me }, other.headers)).status, 403);
  await checkState(other.headers, false);
  const wf = '/api/team/workflow';
  assert.equal((await request(wf, undefined, other.headers)).status, 403);
  const release = {
    confirmed: true,
    provider: 'openai',
    mode: 'existing',
    fields: {},
    revision: record(await (await request(wf, undefined, me.headers)).json()).revision,
  };
  const diagnostic = { action: 'test', revision: release.revision };
  const changeProvider = { action: 'select', provider: 'anthropic', revision: release.revision };
  assert.equal((await request(wf, changeProvider, other.headers)).status, 403);
  assert.equal((await request(wf, changeProvider, me.headers)).status, 400);
  assert.equal((await request(wf, diagnostic, other.headers)).status, 403);
  assert.equal((await request(wf, diagnostic, { cookie: me.headers.cookie })).status, 403);
  assert.equal(
    (await request(wf, diagnostic, { ...me.headers, origin: 'https://other.example' })).status,
    403,
  );
  assert.equal((await request(wf, release, { cookie: me.headers.cookie })).status, 403);
  assert.equal((await request(wf, release, other.headers)).status, 403);
  assert.equal(
    (await request(wf, release, { ...me.headers, origin: 'https://other.example' })).status,
    403,
  );
  assert.equal(render.reads.length, 0);
  assert.equal((await request(wf, release, me.headers)).status, 200);
  assert.equal((await request(control, enable, me.headers)).status, 409);
  render.status = 'ready';
  assert.equal(record(await (await request(wf, undefined, me.headers)).json()).status, 'ready');
  const live = await memberStream();
  assert.equal((await request(control, enable, me.headers)).status, 200);
  assert.match(await live.frame(), /^event: changes\ndata: .*"access"/);
  await live.reader.cancel();
  assert.equal(
    (await request(wf, { ...release, revision: (await setup.status()).revision }, me.headers))
      .status,
    409,
  );
  assert.equal((await request(wf, changeProvider, me.headers)).status, 409);
  assert.equal(render.releases.length, 1);
  await checkState(me.headers, true);
  await checkState(other.headers, true);
  assert.equal((await details(me.headers)).enabled, true);
  assert.equal((await request(control, disable, other.headers)).status, 403);
  assert.deepEqual(dispatches, []);
  const accepted = await submit();
  assert.equal(accepted.status, 202);
  const taskId = record(await accepted.json()).id;
  assert.equal(typeof taskId, 'string');
  for (let n = 0; n < 100 && !dispatches.length; n++) await wait(50);
  assert.deepEqual(dispatches, ['run-bot']);
  assert.equal((await request(control, disable, me.headers)).status, 409);
  await checkState(other.headers, true);
  assert.equal(
    (await request('/api/tasks/' + String(taskId) + '/cancel', {}, other.headers)).status,
    200,
  );
  assert.equal((await request(control, disable, me.headers)).status, 200);
  await checkState(other.headers, false);
  assert.equal((await submit()).status, 400);
  assert.equal((await request(control, enable, me.headers)).status, 200);
  const stale = await invite();
  await admin.query(
    'UPDATE ' + schema + '.tenant_company_memberships SET active=false WHERE user_id=$1',
    [me.id],
  );
  assert.deepEqual(await details(me.headers), { owner: false, links: [] });
  assert.equal((await request(control, disable, me.headers)).status, 403);
  assert.equal((await join(stale.invite)).status, 400);
  assert.equal((await request(path, create, me.headers)).status, 403);
  await admin.query(
    'UPDATE ' + schema + '.tenant_company_memberships SET active=true WHERE user_id=$1',
    [me.id],
  );
  assert.equal((await join(stale.invite)).status, 400);
  assert.equal((await admin.query('SELECT 1 FROM ' + schema + '.tenant_users')).rowCount, 2);
  const revokedStream = await memberStream();
  assert.ok(typeof other.id === 'string' && typeof other.workspace === 'string');
  await revokeMembership(url, { schema, userId: other.id, workspaceId: other.workspace });
  await revokedStream.assertRevoked();
  assert.ok([401, 403].includes((await request('/api/state', undefined, other.headers)).status));
  await app.close();
  app = await start();
  await app.ready;
  base = 'http://127.0.0.1:' + serverPort(app.server);
  const again = await login(key);
  await checkState(again.headers, true);
  assert.equal((await request(control, disable, again.headers)).status, 200);
  await checkState(again.headers, false);
  assert.equal(
    record(
      await (await fetch('http://127.0.0.1:' + serverPort(app.server) + '/api/auth/config')).json(),
    ).mode,
    'team-key',
  );
  await app.close();
  config.app.modelProvider = 'gemini';
  config.app.model = DEFAULT_MODELS.gemini;
  app = await start();
  await app.ready;
  base = 'http://127.0.0.1:' + serverPort(app.server);
  const unqualified = await login(key);
  await checkState(unqualified.headers, false);
  const blocked = await request(control, enable, unqualified.headers);
  assert.equal(blocked.status, 409);
  assert.match(await blocked.text(), /Test your default model/);
  await checkState(unqualified.headers, false);
});

test('guided claim stores the verified workspace and chosen provider, including after a cold start', async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  const suffix = random().slice(0, 12);
  const settings = {
    url,
    schema: 'setup_' + suffix,
    runtime: 'runtime_' + suffix,
    writer: 'writer_' + suffix,
    runtimePassword: random(),
    writerPassword: random(),
    code: random(),
  };
  const secret = random();
  const service = installerServer(settings, secret);
  const host = 'localhost:' + (await listen(service, 0));
  const frontend = createServer((_req, res) => res.end('test'));
  const port = await listen(frontend, 0);
  const origin = 'https://owner.example';
  const workspaceId = 'tea-' + '1'.repeat(20);
  const db = new URL(url);
  db.username = settings.runtime;
  db.password = settings.runtimePassword;
  const config = () =>
    hostedConfig({
      TEAM_KEYS: 'true',
      MULTI_USER: 'true',
      TEAM_SERVICE: host,
      TEAM_SECRET: secret,
      BRIDGE_SECRET: secret,
      DATABASE_URL: db.href,
      DATABASE_SCHEMA: settings.schema,
      APP_URL: origin,
      EXECUTION_ENABLED: 'owner',
      GUIDED_TEAM_SETUP: 'true',
      RENDER_API_KEY: 'fake-key',
      WORKFLOW_SLUG: 'bots',
      RENDER_GIT_REPO_SLUG: 'demo/bots',
      RENDER_GIT_COMMIT: 'a'.repeat(40),
    });
  let app: Awaited<ReturnType<typeof startHosted>> | undefined;
  t.after(async () => {
    await app?.close();
    service.closeAllConnections();
    service.close();
    frontend.closeAllConnections();
    frontend.close();
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try {
      await admin.query('DROP SCHEMA IF EXISTS ' + settings.schema + ' CASCADE');
      await admin.query('DROP ROLE IF EXISTS ' + settings.runtime + ', ' + settings.writer);
    } finally {
      await admin.end();
    }
  });
  let discoveries = 0;
  const start = async () => {
    const current = config();
    current.app.port = 0;
    assert.ok(current.guided);
    current.guided.discover = async () => {
      discoveries++;
      return workspaceId;
    };
    app = await startHosted(current, {
      host: '127.0.0.1',
      renderDeps: {
        dispatch: async () => {
          throw Error('disabled');
        },
        terminate: async () => {},
      },
      startFrontend: () => ({ port, close: async () => {} }),
    });
    return { current, server: app, base: 'http://127.0.0.1:' + serverPort(app.server) };
  };
  const initial = await start();
  for (let n = 0; n < 150 && !initial.server.isReady(); n++) await wait(20);
  const publicConfig = record(await (await fetch(initial.base + '/api/auth/config')).json());
  assert.equal(publicConfig.guided, true);
  assert.equal(publicConfig.needsWorkspace, false);
  assert.ok(!JSON.stringify(publicConfig).includes(workspaceId));
  const ownerKey = issueTeamKey();
  const claim = (provider: string) =>
    fetch(initial.base + '/api/setup', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        code: settings.code,
        company: 'Test',
        name: 'Alex',
        provider,
        workspaceId: 'tea-' + '2'.repeat(20),
        subject: teamIdentity(ownerKey).subject,
      }),
    });
  assert.equal((await claim('unsupported')).status, 400);
  assert.equal((await claim('openai')).status, 200);
  await initial.server.ready;
  assert.equal(initial.current.app.modelProvider, 'openai');
  assert.equal(initial.current.app.model, DEFAULT_MODELS.openai);
  assert.deepEqual(await teamClient(host, secret)({ action: 'status' }), {
    installed: true,
    deployment: { provider: 'openai', workspaceId },
  });
  const request = (path: string, body?: unknown, extra: Record<string, string> = {}) =>
    fetch(initial.base + path, {
      method: body ? 'POST' : 'GET',
      headers: { origin, 'content-type': 'application/json', ...extra },
      body: body ? JSON.stringify(body) : undefined,
    });
  const login = await request('/login', { password: ownerKey });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const profile = record(await (await request('/api/auth/session', undefined, { cookie })).json());
  const headers = {
    cookie,
    'x-render-bots-session': encodeURIComponent(
      JSON.stringify([record(profile.user).id, profile.workspaceId, profile.authorizationVersion]),
    ),
  };
  const get = async (path: string) =>
    record(await (await request(path, undefined, headers)).json());
  assert.equal(record((await get('/api/model-settings')).effective).provider, 'openai');
  const setup = initial.current.app.workflowSetup;
  assert.ok(setup);
  // Read only the local revision, without fetching a real Render Workflow.
  const revision = setup.revision;
  const change = { action: 'select', provider: 'anthropic', revision };
  const switchTo = (input: unknown) => request('/api/team/workflow', input, headers);
  assert.equal((await switchTo({ ...change, provider: 'unknown' })).status, 400);
  assert.equal((await switchTo({ ...change, fields: { key: 'forbidden' } })).status, 400);
  assert.equal((await switchTo(change)).status, 200);
  assert.equal((await switchTo({ ...change, provider: 'openai' })).status, 409);
  assert.equal(record((await get('/api/model-settings')).effective).provider, 'anthropic');
  const ownerInfo = await get('/api/team/invitations');
  assert.equal(ownerInfo.enabled, false);
  assert.equal(ownerInfo.provider, 'anthropic');
  const scope={userId:record(profile.user).id,workspaceId:profile.workspaceId,authorizationVersion:profile.authorizationVersion};
  const directory={provider:'anthropic',ids:['claude-first','claude-selected']};
  const deployment={provider:'anthropic',workspaceId,model:'claude-selected',directory};
  const save=(value:unknown)=>teamClient(host,secret)({action:'enable-model',scope,deployment:value});
  await assert.rejects(save({...deployment,model:'claude-missing'}));
  await assert.rejects(save({...deployment,workspaceId:'tea-'+'9'.repeat(20)}));
  const secondary={provider:'openai',ids:['gpt-first']};
  const saveDirectory=(id:string)=>teamClient(host, secret)({action:'save-directory',scope,current:{workspaceId:id,provider:'anthropic'},directory:secondary});
  await assert.rejects(saveDirectory('tea-'+'9'.repeat(20)));
  assert.deepEqual(await saveDirectory(workspaceId),{owner:true,provider:'openai'});
  assert.deepEqual(await save(deployment),{owner:true,enabled:true});
  assert.deepEqual(record(record((await teamClient(host,secret)({action:'status'})).deployment).directories).openai,secondary);
  secondary.ids=['gpt-updated'];
  assert.deepEqual(await saveDirectory(workspaceId),{owner:true,provider:'openai'});
  await assert.rejects(save({...deployment,model:'claude-first'}));
  const changeDefault=(previousModel:string)=>teamClient(host,secret)({action:'change-default',scope,current:{workspaceId,provider:'anthropic'},previousModel,deployment:{provider:'openai',workspaceId,model:'gpt-updated',directory:secondary}})
  await assert.rejects(changeDefault('claude-stale'))
  assert.equal((await changeDefault('claude-selected')).model,'gpt-updated')
  await assert.rejects(changeDefault('claude-selected'))
  await teamClient(host,secret)({action:'change-default',scope,current:{workspaceId,provider:'openai'},previousModel:'gpt-updated',deployment})
  await initial.server.close();
  const restart = await start();
  await restart.server.ready;
  assert.equal(discoveries, 1);
  assert.equal(restart.current.app.modelProvider, 'anthropic');
  assert.equal(restart.current.app.model, deployment.model);
  assert.ok('modelDirectory' in restart.current.app);
  assert.deepEqual(restart.current.app.modelDirectory,directory);
  assert.ok('modelDirectories' in restart.current.app);
  assert.deepEqual(restart.current.app.modelDirectories,{anthropic:directory,openai:secondary});
  assert.deepEqual(await teamClient(host,secret)({action:'read-tasks'}),{enabled:true});
  assert.ok(restart.current.app.workflowSetup);
  assert.equal(restart.current.app.executionEnabled, false);
});
