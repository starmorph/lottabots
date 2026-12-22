import { workflow, environment } from './workflow-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { record } from '../shared/contracts/validation.ts';
import { hostedConfig, frontendEnvironment } from '../src/hosted/config.ts';
import { privateWriterConfig } from '../src/results/writer.ts';
import { setupServer } from '../src/hosted/setup.ts';
import { listen } from '../src/hosted.ts';
import { issueTeamKey, teamIdentity } from '../src/identity/team-key.ts';
import { testTenancy } from './helpers/model-database.ts';
import { provisionIdentity, revokeMembership } from '../src/tenancy/admin.ts';
import { createApp } from '../src/server.ts';

import { teamSetupTab } from '../web/lib/team-setup.ts';

test('setup links only accept a single known team setup tab', () => {
  for (const tab of ['providers', 'tasks', 'team']) assert.equal(teamSetupTab(tab), tab);
  for (const invalid of [undefined, null, '', 'unknown', ['providers'], { tab: 'tasks' }]) {
    assert.equal(teamSetupTab(invalid), undefined);
  }
});

const origin = 'https://hub.example';
const env = {
  MULTI_USER: 'true',
  TEAM_KEYS: 'true',
  EXECUTION_ENABLED: 'false',
  APP_URL: origin,
  BRIDGE_SECRET: 'b'.repeat(48),
  DATABASE_URL: 'postgresql://db.example/bots',
};

test('setup offers no owner claim, API access or runtime readiness', async (t) => {
  const server = setupServer();
  const base = 'http://127.0.0.1:' + (await listen(server, 0));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  assert.equal((await fetch(base + '/setup-health')).status, 200);
  assert.equal((await fetch(base + '/healthz')).status, 503);
  assert.equal((await fetch(base + '/api/state')).status, 404);
  assert.equal((await fetch(base + '/login', { method: 'POST' })).status, 405);
  assert.match(await (await fetch(base)).text(), /administrator/);
});
test('web and Workflow use the allocated private database name with separate roles', () => {
  const host = 'dpg-test123-a';
  const web = { ...env, TEAM_DATABASE_HOST: host, RUNTIME_PASSWORD: 'r'.repeat(48) };
  const writer = { RESULT_PRIVATE_HOST: host, WRITER_PASSWORD: 'w'.repeat(48) };
  for (const name of ['render_bots_test', 'render_bots', undefined]) {
    const url = new URL(hostedConfig({ ...web, BOTS_DATABASE_NAME: name }).databaseUrl);
    const result = privateWriterConfig({ ...writer, BOTS_DATABASE_NAME: name });
    assert.equal(url.pathname, '/' + (name ?? 'render_bots'));
    assert.equal(result.database, url.pathname.slice(1));
    assert.equal(url.hostname, host);
    assert.equal(result.host, host);
    assert.equal(url.username, 'bots_runtime');
    assert.equal(result.user, 'bots_writer');
  }
  for (const name of ['', '../postgres', 'db?sslmode=disable', 'db#other', 'a'.repeat(64)]) {
    assert.throws(() => hostedConfig({ ...web, BOTS_DATABASE_NAME: name }));
    assert.throws(() => privateWriterConfig({ ...writer, BOTS_DATABASE_NAME: name }));
  }
});

test('template enforces separate setup, private team login and disabled execution', async () => {
  const yaml = await readFile(new URL('../render.yaml', import.meta.url), 'utf8');
  const config = record(parse(yaml));
  assert.ok(Array.isArray(config.projects));
  const envs = record(config.projects[0]).environments;
  assert.ok(Array.isArray(envs));
  const services = record(envs[0]).services;
  assert.ok(Array.isArray(services));
  const web = services.map(record).find((x) => x.type === 'web');
  assert.ok(web);
  assert.equal(web.healthCheckPath, '/setup-health');
  assert.equal(web.numInstances, 1);
  assert.ok(web.disk);
  assert.ok(Array.isArray(web.envVars));
  const vars = new Map(web.envVars.map(record).map((x) => [x.key, x.value]));
  for (const name of ['MULTI_USER', 'TEAM_KEYS', 'DURABLE_RESULT_STORAGE_ENABLED'])
    assert.equal(vars.get(name), 'true');
  assert.equal(vars.get('EXECUTION_ENABLED'), 'owner');
  assert.equal(vars.has('AGENT_CONFIGURED'), false);
  const controlled = {
    ...env,
    EXECUTION_ENABLED: 'owner',
    TEAM_SERVICE: 'team:10000',
    TEAM_SECRET: 's'.repeat(48),
    WORKFLOW_SLUG: 'bots',
    RENDER_WORKSPACE_ID: 'workspace',
    RENDER_API_KEY: 'test',
  };
  const managed = hostedConfig(controlled).app;
  assert.equal(managed.workflowSetup, undefined);
  assert.ok(hostedConfig({ ...controlled, ...environment }).app.workflowSetup);
  assert.equal(
    hostedConfig({ ...controlled, ...environment, EXECUTION_ENABLED: 'false' }).app.workflowSetup,
    undefined,
  );
  const target = services.map(record).find((x) => x.type === 'workflow');
  assert.ok(target);
  assert.equal(target.name, workflow.name);
  assert.equal(target.buildCommand, workflow.buildConfig.buildCommand);
  assert.equal(target.startCommand, workflow.runCommand);
  assert.equal(target.runtime, workflow.buildConfig.runtime);
  assert.equal(target.autoDeployTrigger, workflow.autoDeployTrigger);
  assert.equal(managed.ownerControlsTasks, true);
  assert.equal(managed.executionEnabled, false);
  assert.equal(managed.agentConfigured, false);
  for (const key of [
    'WORKFLOW_SLUG',
    'RENDER_API_KEY',
    'RENDER_WORKSPACE_ID',
    'TEAM_SERVICE',
    'TEAM_SECRET',
  ])
    assert.throws(() => hostedConfig({ ...controlled, [key]: '' }));
  assert.equal(
    hostedConfig({ ...controlled, EXECUTION_ENABLED: 'false' }).app.ownerControlsTasks,
    false,
  );
  for (const name of ['AGENT_PREWARM_ENABLED', 'ROUTINES_ENABLED'])
    assert.equal(vars.get(name), 'false');
  assert.doesNotMatch(
    yaml,
    /tea-[a-z0-9]{20}|onrender\.com|APP_PASSWORD|ANTHROPIC_API_KEY|RENDER_OKTA/,
  );
  const prompts: string[] = [];
  for (const service of services.map(record)) {
    assert.equal(service.autoDeployTrigger, 'off');
    assert.ok(Array.isArray(service.envVars));
    const entries = service.envVars.map(record);
    for (const entry of entries)
      if (entry.sync === false) prompts.push(`${service.name}.${entry.key}`);
    const keys = entries.filter((entry) => entry.key === 'RENDER_API_KEY');
    if (service.type === 'web')
      assert.deepEqual(keys, [
        {
          key: 'RENDER_API_KEY',
          fromService: { type: 'workflow', name: target.name, envVarKey: 'RENDER_API_KEY' },
        },
      ]);
    else if (service.type === 'workflow')
      assert.deepEqual(keys, [{ key: 'RENDER_API_KEY', sync: false }]);
    else assert.deepEqual(keys, []);
    if (service.type === 'web' || service.type === 'workflow') {
      assert.deepEqual(
        entries.filter((entry) => entry.key === 'BOTS_DATABASE_NAME'),
        [
          {
            key: 'BOTS_DATABASE_NAME',
            fromDatabase: { name: 'render-bots-db', property: 'database' },
          },
        ],
      );
    }
    const config = JSON.stringify(service.envVars);
    if (service.type !== 'pserv')
      assert.doesNotMatch(config, /SETUP_CODE|TENANCY_ADMIN|connectionString/);
    if (service.type === 'web') assert.doesNotMatch(config, /WRITER_PASSWORD/);
    if (service.type === 'workflow') assert.doesNotMatch(config, /TEAM_SECRET|RUNTIME_PASSWORD/);
  }
  assert.ok(vars.has('TEAM_SERVICE'));
  assert.equal(vars.get('GUIDED_TEAM_SETUP'), 'true');
  assert.ok(!vars.has('MODEL_PROVIDER') && !vars.has('RENDER_WORKSPACE_ID'));
  assert.deepEqual(prompts, ['render-bots-tasks.RENDER_API_KEY']);
  const team = hostedConfig(env).app;
  assert.ok('teamKeys' in team && team.teamKeys);
  for (const patch of [
    { OIDC_CLIENT_ID: 'one' },
    { MULTI_USER: 'false' },
    { APP_PASSWORD: 'shared' },
    { TEAM_KEYS: 'wrong' },
  ])
    assert.throws(() => hostedConfig({ ...env, ...patch }));
  const oidc = {
    ...env,
    TEAM_KEYS: 'false',
    OIDC_ISSUER: 'https://example.test',
    OIDC_CLIENT_ID: 'client',
    OIDC_CLIENT_SECRET: 'fixture',
  };
  const client = hostedConfig(oidc);
  assert.ok('oidc' in client.app);
  assert.equal(client.app.oidc.clientSecret, 'fixture');
  assert.doesNotMatch(JSON.stringify(frontendEnvironment(client, 1101, oidc)), /fixture/);
});
test('individual login rejects unissued and revoked keys and cancels existing access', async (t) => {
  let stop = async () => {};
  t.after(() => stop());
  const f = await testTenancy(t);
  const key = issueTeamKey();
  const scope = await provisionIdentity(f.adminUrl, {
    schema: f.schema,
    displayName: 'Lee',
    ...teamIdentity(key),
  });
  const app = await createApp(
    hostedConfig(env).app,
    {
      dispatch: async () => {
        throw new Error('Disabled');
      },
      terminate: async () => {},
    },
    f.tenancy,
  );
  stop = () => app.close();
  await app.lab.reconcile();
  app.activate();
  const base = 'http://127.0.0.1:' + (await listen(app.server, 0));
  const login = (password: string, originHeader = origin) =>
    fetch(base + '/login', {
      method: 'POST',
      headers: { Origin: originHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
  assert.equal((await login(key, 'https://foreign.example')).status, 403);
  assert.equal((await login(issueTeamKey())).status, 401);
  const response = await login(key);
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  assert.match(cookie, /HttpOnly; SameSite=Lax; Path=\/; Secure/);
  assert.ok(!cookie.includes(key));
  const session = () =>
    fetch(base + '/api/auth/session', { headers: { cookie: cookie.split(';')[0] } });
  assert.equal(record(await (await session()).json()).workspaceId, scope.workspaceId);
  await revokeMembership(f.adminUrl, { schema: f.schema, ...scope });
  assert.equal((await session()).status, 401);
  assert.equal((await login(key)).status, 401);
});
