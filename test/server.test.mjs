import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { testStore } from './database.mjs';
import { createApp } from '../src/server.ts';
test('HTTP: authentication, CSRF, desktop isolation, stale worker fencing, artifact download and saved chats', async t => {
  const store = await testStore(),
    config = {
      port: 0,
      password: 'a-long-test-password',
      bridgeSecret: 'b'.repeat(40),
      publicUrl: 'https://example.test',
      seconds: 600,
      agentConfigured: true
    };
  const app = await createApp(config, {
    dispatch: async () => 'run-test',
    terminate: async () => {}
  }, store);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  config.port = app.server.address().port;
  const base = `http://127.0.0.1:${config.port}`;
  t.after(async () => {
    await app.close();
    await store.close();
  });
  const req = (path, body, headers = {}) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : {
        Origin: base,
        'Content-Type': 'application/json'
      }),
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  assert.equal((await req('/api/state')).status, 401);
  assert.equal((await req('/login', {
    password: config.password
  }, {
    Origin: 'https://evil.test'
  })).status, 403);
  const login = await req('/login', {
    password: config.password
  });
  const Cookie = login.headers.get('set-cookie').split(';')[0];
  const scout = await (await req('/api/bots/scout/start', {}, {
      Cookie
    })).json(),
    maker = await (await req('/api/bots/maker/start', {}, {
      Cookie
    })).json();
  assert.notEqual(scout.id, maker.id);
  assert.equal((await req(`/bridge/${maker.id}/commands`, undefined, {
    Authorization: `Bearer ${app.lab.session(scout.id).token}`
  })).status, 401);
  assert.equal((await req(`/internal/${scout.id}`, undefined, {
    Authorization: `Bearer ${app.lab.session(scout.id).token}`
  })).status, 401);
  const uploaded = await (await req('/api/artifacts', {
    name: 'input.md',
    content: 'Shared content',
    mime: 'text/markdown'
  }, {
    Cookie
  })).json();
  const file = await req(`/api/artifacts/${uploaded.id}/file`, undefined, {
    Cookie
  });
  assert.equal(await file.text(), 'Shared content');
  assert.match(file.headers.get('content-disposition'), /^attachment/);
  await req('/api/bots/scout/tasks', {
    prompt: 'Use the shared file',
    artifactIds: [uploaded.id],
    requestId: 'request-one'
  }, {
    Cookie
  });
  const snapshot = await (await req('/api/state', undefined, {
    Cookie
  })).json();
  assert.equal(snapshot.bots[0].chats[0].content, 'Use the shared file');
  assert.equal(snapshot.artifacts[0].id, uploaded.id);
  assert.ok(!JSON.stringify(snapshot).includes(app.lab.session(scout.id).token));
  await req('/api/bots/scout/stop', {}, {
    Cookie
  });
  const newer = await (await req('/api/bots/scout/start', {}, {
    Cookie
  })).json();
  await req(`/internal/${scout.id}/stopped`, {
    error: false
  }, {
    Authorization: `Bearer ${config.bridgeSecret}`
  });
  assert.equal(app.lab.desktop('scout').id, newer.id);
  assert.equal(app.lab.desktop('scout').stopped, false);
});
test('HTTP team chain completes across three isolated workers and survives a service restart', async t => {
  const {
    mkdtempSync,
    rmSync
  } = await import('node:fs');
  const {
    tmpdir
  } = await import('node:os');
  const {
    join
  } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'render-bots-http-')),
    path = join(dir, 'data.sqlite');
  let store = await testStore(path),
    config = {
      port: 0,
      password: 'a-long-test-password',
      bridgeSecret: 'c'.repeat(40),
      publicUrl: 'https://example.test',
      seconds: 600,
      agentConfigured: true
    };
  const deps = {
    dispatch: async () => 'test-workflow',
    terminate: async () => {}
  };
  let app = await createApp(config, deps, store);
  const listen = async () => {
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    config.port = app.server.address().port;
  };
  await listen();
  const req = async (route, payload, headers = {}) => {
    const base = `http://127.0.0.1:${config.port}`;
    const r = await fetch(base + route, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: {
        ...(payload === undefined ? {} : {
          Origin: base,
          'Content-Type': 'application/json'
        }),
        ...headers
      },
      body: payload === undefined ? undefined : JSON.stringify(payload)
    });
    const j = await r.json();
    assert.equal(r.ok, true, JSON.stringify(j));
    return j;
  };
  const login = async () => {
    const base = `http://127.0.0.1:${config.port}`;
    const r = await fetch(base + '/login', {
      method: 'POST',
      headers: {
        Origin: base,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        password: config.password
      })
    });
    return {
      Cookie: r.headers.get('set-cookie').split(';')[0]
    };
  };
  let operator = await login();
  const worker = {
    Authorization: `Bearer ${config.bridgeSecret}`
  };
  t.after(async () => {
    await app.close();
    await store.close();
    rmSync(dir, {
      recursive: true,
      force: true
    });
  });
  const root = await req('/api/bots/scout/tasks', {
    prompt: 'Create a research note, then ask Maker to draft and Reviewer to check.',
    requestId: 'http-chain'
  }, operator);
  const process = async (botId, taskId, next) => {
    await app.lab.pump(botId);
    const identity={attemptId:(await store.task(taskId)).attemptId,executionId:`worker-${botId}`};
    await req(`/internal/tasks/${taskId}/claim`,identity,worker);
    const tool = (name,args,callId) => req(`/internal/tasks/${taskId}/tool`,{...identity,name,args,callId,epoch:0},worker);
    const context = await req(`/internal/tasks/${taskId}/context`,identity,worker);
    assert.equal(context.desktop,null);
    assert.equal(context.token,undefined);
    if (context.attachments.length) {
      const content = await tool('read_artifact', {
        id: context.attachments[0].id
      }, 'read');
      assert.match(content.content, /http test evidence/);
    }
    const artifact = await tool('save_artifact', {
      name: `${botId}.md`,
      content: `${botId}: http test evidence`,
      mime: 'text/markdown'
    }, 'save');
    let child;
    if (next) {
      const input = {
        botId: next,
        prompt: 'Continue using the attached evidence',
        artifactIds: [artifact.id]
      };
      child = await tool('handoff', input, 'handoff');
      const duplicate = await tool('handoff', input, 'handoff');
      assert.equal(child.taskId, duplicate.taskId);
    }
    await req(`/internal/tasks/${taskId}/finish`, {
      ...identity,
      text: `${botId} finished`
    }, worker);
    return child;
  };
  await new Promise(r => setImmediate(r));
  const maker = await process('scout', root.id, 'maker');
  await new Promise(r => setImmediate(r));
  const reviewer = await process('maker', maker.taskId, 'reviewer');
  await new Promise(r => setImmediate(r));
  await process('reviewer', reviewer.taskId);
  const before = await req('/api/state', undefined, operator);
  assert.equal(before.artifacts.length, 3);
  assert.ok(before.bots.every(b=>b.desktop===null));
  const chainIds = new Set(['scout', 'maker', 'reviewer']);
  const chainBots = before.bots.filter(bot => chainIds.has(bot.id));
  assert.equal(chainBots.length, 3);
  assert.ok(chainBots.every(bot => bot.tasks.length === 1 && bot.tasks[0].status === 'completed'));
  assert.ok(before.bots.filter(bot => !chainIds.has(bot.id)).every(bot => bot.tasks.length === 0));
  assert.ok(before.bots[0].chats.some(c => c.kind === 'handoff-result' && c.content.includes('maker finished')));
  assert.ok(before.bots[1].chats.some(c => c.kind === 'handoff-result' && c.content.includes('reviewer finished')));
  await app.close();
  await store.close();
  store = await testStore(path);
  app = await createApp(config, deps, store);
  await listen();
  operator = await login();
  const after = await req('/api/state', undefined, operator);
  assert.deepEqual(after.artifacts, before.artifacts);
  assert.deepEqual(after.bots.map(b => b.chats), before.bots.map(b => b.chats));
  const restored = await req(`/api/artifacts/${after.artifacts[0].id}`, undefined, operator);
  assert.match(restored.text, /http test evidence/);
});
