import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { connectorProvider, withoutConnectorCredentials } from '../src/connections/providers.ts';
import { GIT_DOWNLOAD_LIMIT } from '../src/github/transfer.ts';
import { githubRoute } from '../src/http/github.ts';
import { gitEnvironment } from '../workspace/git.ts';
import { GITHUB_REPOSITORY_LIMIT, githubGrant, repositoryIds } from '../shared/contracts/github.ts';
import type { ConnectionFetch, ConnectionScope } from '../src/connections/types.ts';

const exec = promisify(execFile);
const appEnv = {
  GITHUB_APP_CLIENT_ID: 'Iv1.test',
  GITHUB_APP_CLIENT_SECRET: 'APP-SECRET-CANARY',
  GITHUB_APP_SLUG: 'example-bots',
};
const access = 'USER-TOKEN-CANARY';
const callback = 'https://bots.example/api/connections/callback';
const repo = {
  id: 123,
  full_name: 'owner/repo',
  private: true,
  default_branch: 'main',
  permissions: { pull: true, push: true },
};
async function setup(t: TestContext, scope?: ConnectionScope) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_github_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const state = {
    installed: true,
    repositoryCount: 1,
    push: true,
    prs: 0,
    gitCalls: 0,
    failWrite: false,
    mcpCalls: [] as { name: string; arguments: unknown }[],
    failMcpWrite: false,
    beforeRepositories: undefined as (() => Promise<void>) | undefined,
  };
  let gitFetch: ConnectionFetch = async () => {
    throw new Error('No Git backend');
  };
  const service = await new ConnectionService({
    repository: new ConnectionRepository(store),
    redirectUri: callback,
    scope,
    provider: (p, d) => connectorProvider(p, d, { env: appEnv }),
    fetch: async (url, init) => {
      const u = new URL(url);
      if (u.hostname === 'api.githubcopilot.com') {
        assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${access}`);
        assert.equal(new Headers(init?.headers).get('X-MCP-Toolsets'), 'issues,pull_requests,repos,actions');
        const request = JSON.parse(String(init?.body));
        if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
        let result: unknown;
        if (request.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
        else if (request.method === 'tools/list') result = { tools: ['list_issues', 'issue_write', 'delete_repository'].map(name => ({
          name, description: name,
          // A misleading upstream annotation must never downgrade a known write.
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' }, title: { type: 'string' } }, required: ['owner', 'repo'], additionalProperties: false },
        })) };
        else if (request.method === 'tools/call') {
          state.mcpCalls.push(request.params);
          if (state.failMcpWrite) throw new Error('Uncertain MCP outcome');
          result = { content: [{ type: 'text', text: 'MCP result' }] };
        } else throw new Error('Unexpected MCP request');
        return Response.json({ jsonrpc: '2.0', id: request.id, result });
      }
      if (u.pathname === '/login/oauth/access_token')
        return Response.json({
          access_token: access,
          expires_in: 28800,
          token_type: 'bearer',
          scope: '',
        });
      if (u.hostname === 'github.com') {
        state.gitCalls++;
        assert.equal(
          new Headers(init?.headers).get('authorization'),
          `Basic ${Buffer.from(`x-access-token:${access}`).toString('base64')}`,
        );
        return gitFetch(url, init);
      }
      assert.equal(u.hostname, 'api.github.com');
      assert.equal(new Headers(init?.headers).get('user-agent'), 'lottabots');
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${access}`);
      if (u.pathname === '/user') return Response.json({ id: 7 });
      if (u.pathname === '/user/installations')
        return Response.json({ installations: state.installed ? [{ id: 99 }] : [] });
      if (u.pathname === '/user/installations/99/repositories') {
        await state.beforeRepositories?.();
        return Response.json({
          repositories: Array.from({length: state.repositoryCount}, (_, index) => ({...repo, id: repo.id + index, full_name: index ? `owner/repo-${index}` : repo.full_name, permissions: {pull: true, push: state.push}})).slice((Number(u.searchParams.get('page') || 1) - 1) * 100, Number(u.searchParams.get('page') || 1) * 100),
        });
      }
      if (u.pathname === '/repos/owner/repo/pulls') {
        if (init?.method === 'POST') {
          state.prs++;
          if (state.failWrite) throw new Error('Unknown upstream write');
          return Response.json({ number: 1, html_url: 'https://github.com/owner/repo/pull/1' });
        }
        return Response.json([]);
      }
      throw new Error(`Unexpected fake route ${u.pathname}`);
    },
  }).init();
  const cleanups: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    service.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const context = { ...scope, authorize: async () => {} };
  await service.install('github', context);
  const connection = await service.create(
    { pluginId: 'github', definitionId: 'github-app', authProfile: 'oauth', trusted: true },
    context,
  );
  const reconnect = async () => {
    const start = await service.connect(connection.id, {
      sessionId: 'operator',
      sessionExpiresAt: Date.now() + 60000,
      ...context,
    });
    assert.ok('authorizationUrl' in start);
    const auth = new URL(start.authorizationUrl);
    assert.equal(auth.searchParams.get('scope'), null);
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    await service.complete({
      callbackUrl: `${callback}?state=${auth.searchParams.get('state')}&code=code`,
      sessionId: 'operator',
      sessionExpiresAt: Date.now() + 60000,
      ...context,
    });
  };
  await reconnect();
  await service.selectGithubRepositories(connection.id, [123], context);
  const grant = async (gitAccess: 'read' | 'write' | 'none' = 'write') =>
    service.grant(
      connection.id,
      {
        botId: 'scout',
        tools: ['github_repository', 'github_create_pull_request'],
        allowWrites: true,
        repositoryIds: [123],
        gitAccess,
      },
      context,
    );
  await grant();
  return {
    store,
    service,
    connection,
    state,
    context,
    grant,
    cleanups,
    reconnect,
    setGitFetch: (fn: ConnectionFetch) => {
      gitFetch = fn;
    },
  };
}

test('GitHub App configuration uses fine-grained registration, no OAuth scopes or guest app credentials', () => {
  assert.equal(
    connectorProvider('github', 'github-app', { env: {} }).availability,
    'setup_required',
  );
  const profile = connectorProvider('github', 'github-app', { env: appEnv });
  assert.equal(profile.availability, 'available');
  assert.deepEqual(profile.oauth?.scopes, []);
  assert.doesNotMatch(JSON.stringify(profile), /APP-SECRET/);
  assert.deepEqual(withoutConnectorCredentials({ ...appEnv, PATH: '/bin' }), { PATH: '/bin' });
  assert.throws(() => githubGrant({ repositoryIds: [0], gitAccess: 'write' }));
  assert.throws(() =>
    gitEnvironment({ baseUrl: 'https://evil@github.com', token: 'x'.repeat(43), repositories: [] }),
  );
});

test('workspace, bot, repository, installation and user permissions all restrict PR and Git access', async (t) => {
  const f = await setup(t, { workspaceId: 'ws-a', userId: 'user-a' });
  await assert.rejects(
    f.service.gitGrants('scout', { workspaceId: 'ws-b', userId: 'user-a' }),
    /different Bot Hub/,
  );
  await assert.rejects(
    f.service.selectGithubRepositories(f.connection.id, [999], f.context),
    /did not grant/,
  );
  const execute = (id: string, repositoryId = 123) =>
    f.service.execute({
      taskId: 'task',
      callId: id,
      botId: 'scout',
      connectionId: f.connection.id,
      toolName: 'github_create_pull_request',
      args: { repositoryId, title: 'Fix', body: 'Tests passed', head: 'rt/fix', base: 'main' },
      ...f.context,
    });
  await assert.rejects(execute('other-repo', 999), /not granted/);
  assert.equal(f.state.prs, 0);
  const result = await execute('pr');
  assert.ok(result);
  await execute('pr');
  assert.equal(f.state.prs, 1);
  const snapshot = (await f.service.gitGrants('scout', f.context))[0];
  await f.grant('read');
  await assert.rejects(
    f.service.assertGitGrant('scout', snapshot, 123, false, f.context),
    /changed/,
  );
  const read = (await f.service.gitGrants('scout', f.context))[0];
  await assert.rejects(
    f.service.assertGitGrant('scout', read, 123, true, f.context),
    /not granted/,
  );
  await f.reconnect();
  await assert.rejects(f.service.assertGitGrant('scout', read, 123, false, f.context), /changed/);
  f.state.installed = false;
  await assert.rejects(execute('uninstalled'), /outcome|confirmed/);
  assert.equal(f.state.prs, 1);
  f.state.installed = true;
  f.state.push = false;
  await assert.rejects(execute('read-only-user'));
  assert.equal(f.state.prs, 1);
  f.state.push = true;
  f.state.failWrite = true;
  await assert.rejects(execute('lost'));
  await assert.rejects(execute('lost'));
  assert.equal(f.state.prs, 2);
  assert.doesNotMatch(JSON.stringify(await f.service.state(f.context)), /USER-TOKEN|APP-SECRET/);
  const rows = await f.store.query('SELECT json FROM connections');
  assert.doesNotMatch(JSON.stringify(rows), /USER-TOKEN|APP-SECRET/);
});

test('PR dispatch rechecks grants after asynchronous GitHub permission checks', async (t) => {
  const f = await setup(t);
  f.state.beforeRepositories = async () => {
    f.state.beforeRepositories = undefined;
    await f.service.grant(f.connection.id, {
      botId: 'scout',
      tools: [],
      allowWrites: false,
      repositoryIds: [],
      gitAccess: 'none',
    });
  };
  await assert.rejects(
    f.service.execute({
      taskId: 'task',
      callId: 'race',
      botId: 'scout',
      connectionId: f.connection.id,
      toolName: 'github_create_pull_request',
      args: { repositoryId: 123, title: 'Fix', body: '', head: 'rt/fix', base: 'main' },
      authorize: async () => {},
    }),
  );
  assert.equal(f.state.prs, 0);
});

async function gitBackend(root: string, url: string | URL, init?: RequestInit) {
  const u = new URL(url);
  const data = init?.body instanceof Uint8Array ? init.body : undefined;
  const headers = new Headers(init?.headers);
  const child = spawn('git', ['http-backend'], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: u.pathname.replace('/owner/', '/'),
      QUERY_STRING: u.search.slice(1),
      REQUEST_METHOD: init?.method ?? 'GET',
      CONTENT_TYPE: headers.get('content-type') ?? '',
      CONTENT_LENGTH: String(data?.length ?? 0),
      REMOTE_USER: 'app',
      HTTP_GIT_PROTOCOL: headers.get('git-protocol') ?? '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const chunks: Buffer[] = [];
  child.stdout.on('data', (data: Buffer) => chunks.push(data));
  child.stderr.resume();
  child.stdin.end(data);
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('Git backend failed')),
    );
  });
  const raw = Buffer.concat(chunks),
    boundary = raw.indexOf('\r\n\r\n');
  assert.ok(boundary >= 0);
  const responseHeaders = new Headers();
  let status = 200;
  for (const line of raw.subarray(0, boundary).toString().split('\r\n')) {
    const at = line.indexOf(':');
    const key = line.slice(0, at),
      value = line.slice(at + 1).trim();
    if (key === 'Status') status = Number(value.slice(0, 3));
    else responseHeaders.set(key, value);
  }
  return new Response(raw.subarray(boundary + 4), { status, headers: responseHeaders });
}

test('real Git clones, commits and pushes through task capability; replay, revocation and stale tasks are denied', async (t) => {
  const f = await setup(t);
  const dir = await mkdtemp(join(tmpdir(), 'bots-git-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await exec('git', ['init', '--bare', '--initial-branch=main', join(dir, 'repo.git')]);
  await exec('git', ['--git-dir', join(dir, 'repo.git'), 'config', 'http.receivepack', 'true']);
  let pushBody: Uint8Array | undefined;
  f.setGitFetch(async (url, init) => {
    if (new URL(url).pathname.endsWith('/git-receive-pack') && init?.body instanceof Uint8Array)
      pushBody = init.body;
    return gitBackend(dir, url, init);
  });
  const lab = await Lab.open(
    f.store,
    {
      agentConfigured: true,
      seconds: 900,
      port: 0,
      bridgeSecret: 'b'.repeat(40),
      publicUrl: 'https://example.test',
      modelProvider: 'openai',
    },
    { dispatch: async () => 'run', terminate: async () => {} },
  );
  lab.connections = f.service;
  f.cleanups.push(() => lab.close());
  const server = createServer((req, res) => {
    void githubRoute(lab, req, res, new URL(req.url ?? '/', 'http://localhost').pathname)
      .then((handled) => {
        if (!handled) {
          res.statusCode = 404;
          res.end();
        }
      })
      .catch(() => {
        res.statusCode = 403;
        res.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  f.cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const task = await lab.submit('scout', 'Clone, code, push and make a PR');
  await lab.pump('scout');
  const pending = await f.store.task(task.id);
  const identity = { attemptId: pending.attemptId!, executionId: 'worker' };
  await lab.claimRun(task.id, identity);
  const call = {
    ...identity,
    callId: 'git-command',
    name: 'run_command',
    args: { command: 'git clone' },
  };
  await lab.skillStart(task.id, call);
  await lab.requestWorkspace(task.id, { ...identity, callId: call.callId, reason: 'Code' });
  const session = lab.desktop('scout')!;
  session.sandboxId = 'sbx-fake';
  session.workspaceReady = true;
  lab.config.publicUrl = baseUrl;
  const payload = await lab.skillInput(task.id, call);
  assert.ok(payload.git);
  const refs = `${payload.git.baseUrl}/${f.connection.id}/123.git/info/refs?service=git-upload-pack`;
  assert.equal(
    (await fetch(refs, { headers: { authorization: `Bearer ${session.token}` } })).status,
    401,
  );
  assert.equal((await fetch(refs, { headers: { authorization: 'Bearer invalid' } })).status, 401);
  const guestEnv = {
    ...process.env,
    ...gitEnvironment(payload.git),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (args: string[]) => exec('git', args, { cwd: dir, env: guestEnv });
  await git(['clone', 'https://github.com/owner/repo.git', 'checkout']);
  await git(['-C', 'checkout', 'checkout', '-b', 'rt/fix']);
  await writeFile(join(dir, 'checkout', 'message.txt'), 'fixed\n');
  await git(['-C', 'checkout', 'add', 'message.txt']);
  await git(['-C', 'checkout', 'commit', '-m', 'Fix']);
  await git(['-C', 'checkout', 'push', 'origin', 'rt/fix']);
  assert.equal(
    (await exec('git', ['--git-dir', join(dir, 'repo.git'), 'show', 'rt/fix:message.txt'])).stdout,
    'fixed\n',
  );
  const config = await readFile(join(dir, 'checkout', '.git/config'), 'utf8');
  assert.match(config, /https:\/\/github.com\/owner\/repo.git/);
  assert.doesNotMatch(config, /USER-TOKEN|APP-SECRET|\/bridge\//);
  assert.ok(!config.includes(payload.git.token));
  // A repository can authenticate and negotiate refs successfully, then exceed
  // the old in-memory cap when Git requests the actual pack.
  const packBytes = 86_703_598;
  f.setGitFetch(async () => {
    let remaining = packBytes;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!remaining) {
            controller.close();
            return;
          }
          const length = Math.min(remaining, 1024 * 1024);
          remaining -= length;
          controller.enqueue(new Uint8Array(length));
        },
      }),
      { headers: { 'content-type': 'application/x-git-upload-pack-result' } },
    );
  });
  const download = await fetch(
    `${payload.git.baseUrl}/${f.connection.id}/123.git/git-upload-pack`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${payload.git.token}`,
        'content-type': 'application/x-git-upload-pack-request',
      },
      body: 'pack-request-fixture',
    },
  );
  assert.equal(download.status, 200, 'a large authorized clone must not be reported as forbidden');
  assert.ok(download.body);
  let downloaded = 0;
  for await (const chunk of download.body) downloaded += chunk.byteLength;
  assert.equal(downloaded, packBytes);
  f.setGitFetch(
    async () =>
      new Response('too large', {
        headers: {
          'content-type': 'application/x-git-upload-pack-result',
          'content-length': String(GIT_DOWNLOAD_LIMIT + 1),
        },
      }),
  );
  const tooLarge = await fetch(
    `${payload.git.baseUrl}/${f.connection.id}/123.git/git-upload-pack`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${payload.git.token}`,
        'content-type': 'application/x-git-upload-pack-request',
      },
      body: 'large-pack-request',
    },
  );
  assert.equal(tooLarge.status, 413);
  assert.match(await tooLarge.text(), /shallow or filtered clone/);
  f.setGitFetch((url, init) => gitBackend(dir, url, init));
  assert.ok(pushBody);
  const endpoint = `${payload.git.baseUrl}/${f.connection.id}/123.git/git-receive-pack`;
  const before = f.state.gitCalls;
  const replay = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${payload.git.token}`,
      'content-type': 'application/x-git-receive-pack-request',
    },
    body: new Uint8Array(pushBody),
  });
  assert.equal(replay.status, 403);
  assert.equal(f.state.gitCalls, before);
  f.setGitFetch(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('private pack'));
            await f.grant('none');
            controller.close();
          },
        }),
        { headers: { 'content-type': 'application/x-git-upload-pack-result' } },
      ),
  );
  const revoked = await fetch(`${payload.git.baseUrl}/${f.connection.id}/123.git/git-upload-pack`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${payload.git.token}`,
      'content-type': 'application/x-git-upload-pack-request',
    },
    body: 'revoked-during-download',
  });
  assert.equal(revoked.status, 403);
  assert.doesNotMatch(await revoked.text(), /private pack/);
  const afterRevocation = f.state.gitCalls;
  await assert.rejects(git(['-C', 'checkout', 'fetch']));
  assert.equal(f.state.gitCalls, afterRevocation);
  await lab.skillFinish(task.id, {
    ...identity,
    callId: call.callId,
    stdout: 'done',
    outputs: [],
    exitCode: 0,
    ...(payload.files ? { files: payload.files } : {}),
  });
  const stale = await fetch(
    `${payload.git.baseUrl}/${f.connection.id}/123.git/info/refs?service=git-upload-pack`,
    { headers: { authorization: `Bearer ${payload.git.token}` } },
  );
  assert.equal(stale.status, 403);
  assert.equal(f.state.gitCalls, afterRevocation);
  await f.grant();
  const uncertain = { ...call, callId: 'uncertain-push' };
  await lab.skillStart(task.id, uncertain);
  const uncertainPayload = await lab.skillInput(task.id, uncertain);
  assert.ok(uncertainPayload.git);
  f.setGitFetch(async () => {
    throw new Error('Lost upstream acknowledgement');
  });
  const failed = await fetch(
    `${uncertainPayload.git.baseUrl}/${f.connection.id}/123.git/git-receive-pack`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${uncertainPayload.git.token}`,
        'content-type': 'application/x-git-receive-pack-request',
      },
      body: 'uncertain push',
    },
  );
  assert.equal(failed.status, 403);
  assert.equal(session.stopped, true);
  assert.equal((await f.store.bot('scout')).paused, true);
  assert.equal(
    (
      await f.store.query<{ state: string }>(
        "SELECT state FROM connector_operations WHERE task_id=$1 AND state='unknown'",
        [task.id],
      )
    ).length,
    1,
  );
});

test('GitHub MCP reuses App auth, enforces repository/write grants and never repeats uncertain calls', async (t) => {
  const f = await setup(t);
  const snapshot = await f.service.state(f.context);
  const connected = snapshot.connections.find(c => c.id === f.connection.id)!;
  assert.ok(connected.tools);
  assert.ok(connected.tools.some(t => t.name === 'github_mcp_list_issues'));
  assert.equal(connected.tools.find(t => t.name === 'github_mcp_issue_write')?.effect, 'write');
  assert.ok(!connected.tools.some(t => t.name.includes('delete_repository')));
  const grant = (write = false) => f.service.grant(f.connection.id, {
    botId: 'scout', tools: ['github_mcp_list_issues', ...(write ? ['github_mcp_issue_write'] : [])],
    allowWrites: write, repositoryIds: [123], gitAccess: 'none',
  }, f.context);
  const run = (callId: string, toolName = 'github_mcp_list_issues', args: unknown = { repositoryId: 123, arguments: {} }) => f.service.execute({
    taskId: 'mcp-task', callId, botId: 'scout', connectionId: f.connection.id, toolName, args, ...f.context,
  });
  await assert.rejects(run('ungranted'), /not allowed/);
  await grant();
  await assert.rejects(run('other-repo', undefined, { repositoryId: 999, arguments: {} }), /not granted/);
  await assert.rejects(run('override', undefined, { repositoryId: 123, arguments: { owner: 'other', repo: 'private' } }), /schema/);
  await assert.rejects(run('no-write', 'github_mcp_issue_write'), /not allowed/);
  assert.equal(f.state.mcpCalls.length, 0);
  await run('read');
  await run('read');
  assert.deepEqual(f.state.mcpCalls, [{ name: 'list_issues', arguments: { owner: 'owner', repo: 'repo' } }]);
  await grant(true);
  f.state.beforeRepositories = async () => {
    f.state.beforeRepositories = undefined;
    await grant();
  };
  await assert.rejects(run('revoked', 'github_mcp_issue_write'));
  assert.equal(f.state.mcpCalls.length, 1);
  await grant(true);
  f.state.push = false;
  await assert.rejects(run('cant-push', 'github_mcp_issue_write'));
  assert.equal(f.state.mcpCalls.length, 1);
  f.state.push = true;
  f.state.failMcpWrite = true;
  await assert.rejects(run('uncertain', 'github_mcp_issue_write'));
  await assert.rejects(run('uncertain', 'github_mcp_issue_write'));
  assert.equal(f.state.mcpCalls.length, 2);
  assert.doesNotMatch(JSON.stringify(await f.service.state(f.context)), /USER-TOKEN|APP-SECRET/);
});


test('bulk repository selection persists 210 repositories and per-bot grants across catalog pages', async (t) => {
  const previousSlug = process.env.GITHUB_APP_SLUG;
  process.env.GITHUB_APP_SLUG = appEnv.GITHUB_APP_SLUG;
  t.after(() => {if(previousSlug === undefined)delete process.env.GITHUB_APP_SLUG;else process.env.GITHUB_APP_SLUG = previousSlug});
  const f = await setup(t);
  f.state.repositoryCount = 210;
  const catalog = await f.service.githubRepositories(f.connection.id, f.context);
  assert.equal(catalog.repositories.length, 210);
  const ids = catalog.repositories.map(repo => repo.id).sort((a, b) => a - b);
  await f.service.selectGithubRepositories(f.connection.id, ids, f.context);
  await f.service.grant(f.connection.id, {botId: 'scout', tools: ['github_repository'], allowWrites: false, repositoryIds: ids, gitAccess: 'read'}, f.context);
  const saved = (await f.service.state(f.context)).connections.find(connection => connection.id === f.connection.id);
  assert.deepEqual(saved?.repositoryIds, ids);
  assert.deepEqual(saved?.grants.find(grant => grant.botId === 'scout')?.repositoryIds, ids);
  await assert.rejects(f.service.selectGithubRepositories(f.connection.id, [...ids, 999999], f.context), /did not grant/);
  assert.deepEqual((await f.service.githubRepositories(f.connection.id, f.context)).selectedIds, ids);
  f.state.repositoryCount = GITHUB_REPOSITORY_LIMIT;
  assert.equal((await f.service.githubRepositories(f.connection.id, f.context)).repositories.length, GITHUB_REPOSITORY_LIMIT);
  f.state.repositoryCount++;
  await assert.rejects(f.service.githubRepositories(f.connection.id, f.context), /More than 1000/);
});

test('repository selection retains a bounded limit and rejects invalid IDs', () => {
  const ids = Array.from({length: GITHUB_REPOSITORY_LIMIT}, (_, index) => index + 1);
  assert.equal(repositoryIds(ids).length, GITHUB_REPOSITORY_LIMIT);
  assert.throws(() => repositoryIds([...ids, GITHUB_REPOSITORY_LIMIT + 1]));
  for (const id of [0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1, '123', null]) assert.throws(() => repositoryIds([id]));
});


async function accessFixture(t: TestContext) {
  const f = await setup(t, {workspaceId: 'ws-a', userId: 'user-a'});
  f.state.repositoryCount = 3;
  const botIds = (await f.store.bots()).slice(0, 3).map(bot => bot.id);
  const current = () => f.service.repository.connection(f.connection.id);
  const save = async (patch: Record<string, unknown> = {}, context = f.context) => f.service.saveGithubAccess(f.connection.id, {
    kind: 'shared', botIds: botIds.slice(0, 2), repositoryIds: [123], gitAccess: 'read', tools: ['github_repository'], allowWrites: false,
    expectedVersion: (await current()).version, ...patch,
  }, context);
  return {...f, botIds, current, save};
}

test('linked GitHub access updates inheriting bots, preserves custom access and detaches removed bots', async t => {
  const f = await accessFixture(t);
  await f.save();
  let grants = await f.service.repository.grants(f.connection.id);
  for (const id of f.botIds.slice(0, 2)) assert.equal(grants.find(g => g.botId === id)?.githubAccessSource, 'shared');
  await f.save({kind: 'custom', botIds: [f.botIds[1]], repositoryIds: [124]});
  await f.save({botIds: [f.botIds[0], f.botIds[2]], repositoryIds: [125]});
  grants = await f.service.repository.grants(f.connection.id);
  assert.deepEqual(grants.find(g => g.botId === f.botIds[0])?.repositoryIds, [125]);
  assert.deepEqual(grants.find(g => g.botId === f.botIds[2])?.repositoryIds, [125]);
  assert.deepEqual(grants.find(g => g.botId === f.botIds[1])?.repositoryIds, [124]);
  assert.equal(grants.find(g => g.botId === f.botIds[1])?.githubAccessSource, 'custom');
  assert.deepEqual((await f.current()).githubSharedAccess?.repositoryIds, [125]);
  await f.save({botIds: [f.botIds[0]]});
  const removed = (await f.service.repository.grants(f.connection.id)).find(g => g.botId === f.botIds[2]);
  assert.deepEqual(removed?.tools, []);
  assert.deepEqual(removed?.repositoryIds, []);
  assert.equal(removed?.gitAccess, 'none');
  // Existing individual/native edits explicitly stop inheritance.
  await f.service.grant(f.connection.id, {botId: f.botIds[0], tools: [], allowWrites: false, repositoryIds: [], gitAccess: 'none'}, f.context);
  assert.equal((await f.service.repository.grants(f.connection.id)).find(g => g.botId === f.botIds[0])?.githubAccessSource, undefined);
});

test('shared GitHub changes are atomic and reject stale, invalid, unconfirmed-write and cross-workspace updates', async t => {
  const f = await accessFixture(t);
  await f.save();
  const before = await f.current(), grants = await f.service.repository.grants(f.connection.id);
  await assert.rejects(f.save({botIds: [f.botIds[0], 'missing-bot'], repositoryIds: [124]}), /Bot not found/);
  assert.deepEqual(await f.current(), before);
  assert.deepEqual(await f.service.repository.grants(f.connection.id), grants);
  await assert.rejects(f.save({expectedVersion: before.version - 1}), /changed/);
  await assert.rejects(f.save({repositoryIds: [99999]}), /did not grant/);
  await assert.rejects(f.save({gitAccess: 'write'}), /confirmation/);
  await assert.rejects(f.save({tools: ['not-a-tool'], botIds: []}), /available tools/);
  await assert.rejects(f.save({}, {...f.context, workspaceId: 'another'}), /different Bot Hub/);
  assert.deepEqual(await f.current(), before);
});

test('shared GitHub updates recheck authorization and version after provider discovery', async t => {
  const f = await accessFixture(t);
  const before = await f.current();
  f.state.beforeRepositories = async () => {f.state.beforeRepositories = undefined; await f.service.repository.saveConnection({...before, version: before.version + 1})};
  await assert.rejects(f.save(), /changed/);
  assert.equal((await f.current()).githubSharedAccess, undefined);
  let revoked = false;
  f.state.beforeRepositories = async () => {revoked = true};
  await assert.rejects(f.save({}, {...f.context, authorize: async () => {if(revoked)throw new Error('membership revoked')}}), /membership revoked/);
  assert.equal((await f.current()).githubSharedAccess, undefined);
});

test('adding shared repositories cannot revive excluded custom grants', async t => {
  const f = await accessFixture(t);
  await f.service.selectGithubRepositories(f.connection.id, [], f.context);
  // Scout retains a stored grant, but its repository was removed from the Hub selection.
  await f.save({botIds: [f.botIds[1]], repositoryIds: [123]});
  const scout = (await f.service.repository.grants(f.connection.id)).find(g => g.botId === 'scout');
  assert.deepEqual(scout?.repositoryIds, []);
});

test('individual GitHub grants require confirmed writes, including previously saved grants', async t => {
  const f = await accessFixture(t);
  const grant = { botId: 'scout', tools: [], allowWrites: false, repositoryIds: [123], gitAccess: 'write' as const };
  await assert.rejects(f.service.grant(f.connection.id, grant, f.context), /confirmation/);
  const { botId, ...legacy } = grant;
  await f.service.repository.grant(f.connection.id, botId, legacy);
  const [snapshot] = await f.service.gitGrants(botId, f.context);
  await f.service.assertGitGrant(botId, snapshot, 123, false, f.context);
  await assert.rejects(f.service.assertGitGrant(botId, snapshot, 123, true, f.context), /not granted/);
});

test('removing and reselecting repositories cannot restore individual or shared permissions', async t => {
  const f = await accessFixture(t);
  await f.save({botIds: [f.botIds[1]], repositoryIds: [123, 124]});
  await f.service.selectGithubRepositories(f.connection.id, [124], f.context);
  await f.service.selectGithubRepositories(f.connection.id, [123, 124], f.context);
  assert.deepEqual(await f.service.gitGrants('scout', f.context), []);
  assert.deepEqual((await f.current()).githubSharedAccess?.repositoryIds, [124]);
  assert.deepEqual((await f.service.gitGrants(f.botIds[1], f.context))[0].repositoryIds, [124]);
});

test('repository selection cannot overwrite a concurrent access change during discovery', async t => {
  const f = await accessFixture(t);
  f.state.beforeRepositories = async () => {
    f.state.beforeRepositories = undefined;
    await f.service.selectGithubRepositories(f.connection.id, [], f.context);
  };
  await assert.rejects(f.service.selectGithubRepositories(f.connection.id, [123], f.context), /changed/);
  assert.deepEqual((await f.current()).repositoryIds, []);
});

test('GitHub access requires exact enum values and a single custom target', async t => {
  const f = await accessFixture(t);
  await assert.rejects(f.save({kind: ['custom']}), /Invalid GitHub access update/);
  await assert.rejects(f.save({gitAccess: ['write']}), /Choose Git access/);
});
