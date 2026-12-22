import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import { act, createElement, isValidElement } from 'react';
import { parseHTML } from 'linkedom';
import { transformWithOxc } from 'vite';
import { watchAppVersion } from '../web/lib/app-version.ts';

test('release checks ignore downtime, preserve notices offline, pause in hidden tabs and stop cleanly', async (t) => {
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const window = new EventTarget();
  const globals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({ document, window })) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  let response = () => Promise.resolve(Response.json({ version: 'loaded-build' }));
  let calls = 0;
  let signal: AbortSignal | null | undefined;
  t.mock.method(globalThis, 'fetch', (_url: string, options: RequestInit) => {
    calls++;
    assert.match(_url, /^\/app-version\.json\?check=\d+$/);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    signal = options.signal;
    return response();
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const changes: Array<string | null> = [];
  const stop = watchAppVersion('loaded-build', (version) => changes.push(version));
  const poll = async () => {
    t.mock.timers.tick(60_000);
    await setImmediate();
  };
  try {
    await setImmediate();
    assert.deepEqual(changes, []);
    for (const invalid of [null, {}, { version: '' }, { version: 123 }, { version: '<html>' }]) {
      response = () => Promise.resolve(Response.json(invalid));
      await poll();
    }
    response = () => Promise.resolve(new Response('Deploying', { status: 503 }));
    await poll();
    assert.deepEqual(changes, []);
    response = () => Promise.resolve(Response.json({ version: 'new-build' }));
    window.dispatchEvent(new Event('focus'));
    await setImmediate();
    assert.deepEqual(changes, ['new-build']);
    response = () => Promise.reject(new Error('Offline'));
    await poll();
    assert.deepEqual(changes, ['new-build']);
    document.visibilityState = 'hidden';
    const beforeHidden = calls;
    await poll();
    assert.equal(calls, beforeHidden);
    document.visibilityState = 'visible';
    response = () => Promise.resolve(Response.json({ version: 'loaded-build' }));
    document.dispatchEvent(new Event('visibilitychange'));
    await setImmediate();
    assert.deepEqual(changes, ['new-build', null]);
    let finish: (value: Response) => void = () => {};
    response = () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      });
    window.dispatchEvent(new Event('online'));
    const beforePending = calls;
    await poll();
    assert.equal(calls, beforePending, 'Only one release check can be in flight');
    stop();
    assert.equal(signal?.aborted, true);
    finish(Response.json({ version: 'late-build' }));
    await setImmediate();
    await poll();
    window.dispatchEvent(new Event('focus'));
    assert.equal(calls, beforePending);
    assert.deepEqual(changes, ['new-build', null]);
  } finally {
    stop();
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('the actual toast detects an already-new release, defers, reopens and refreshes only on click', async (t) => {
  const require = createRequire(import.meta.url);
  const source = (
    await readFile(new URL('../web/components/app-update.tsx', import.meta.url), 'utf8')
  )
    .replace("import './app-update.css';", '')
    .replace("'react'", JSON.stringify(pathToFileURL(require.resolve('react')).href))
    .replace("'lucide-react'", JSON.stringify(pathToFileURL(require.resolve('lucide-react')).href))
    .replace(
      "'../lib/app-version.ts'",
      JSON.stringify(new URL('../web/lib/app-version.ts', import.meta.url).href),
    )
    .replaceAll('import.meta.env.VITE_APP_VERSION', "'loaded-build'")
    .replaceAll('import.meta.env.PROD', 'true');
  const { code } = await transformWithOxc(
    `import React from ${JSON.stringify(pathToFileURL(require.resolve('react')).href)};\n${source}`,
    'app-update.tsx',
    { jsx: { runtime: 'classic' } },
  );
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
  );
  const candidate: unknown = module.AppUpdate;
  if (typeof candidate !== 'function') throw new Error('Missing app update component');
  const component = candidate;
  function App() {
    const result: unknown = component();
    assert.ok(result === null || isValidElement(result));
    return result;
  }
  const { window, document } = parseHTML('<html><body><main id="root"></main></body></html>');
  let reloads = 0;
  const globals = new Map<string, PropertyDescriptor | undefined>();
  Object.defineProperty(window, 'location', {
    value: { reload: () => reloads++ },
    configurable: true,
  });
  for (const [name, value] of Object.entries({
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  let deployed = 'new-build';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: deployed }));
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root');
  assert.ok(host);
  const root = createRoot(host);
  const click = async (selector: string) => {
    const button = host.querySelector(selector);
    assert.ok(button);
    await act(async () => {
      button.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
  };
  try {
    await act(async () => {
      root.render(createElement(App));
      await setImmediate();
    });
    assert.match(host.textContent ?? '', /New version available/);
    assert.equal(reloads, 0);
    await click('.app-update-later');
    assert.equal(host.querySelector('.app-update-toast'), null);
    assert.match(host.textContent ?? '', /Update available/);
    await act(async () => {
      window.dispatchEvent(new window.Event('focus'));
      await setImmediate();
    });
    assert.equal(host.querySelector('.app-update-toast'), null, 'The same release stays deferred');
    await click('.app-update-reminder');
    await click('.app-update-refresh');
    assert.equal(reloads, 1);
    await click('.app-update-later');
    deployed = 'even-newer-build';
    await act(async () => {
      window.dispatchEvent(new window.Event('online'));
      await setImmediate();
    });
    assert.ok(
      host.querySelector('.app-update-toast'),
      'A subsequent release shows the full notice',
    );
    deployed = 'loaded-build';
    await act(async () => {
      window.dispatchEvent(new window.Event('focus'));
      await setImmediate();
    });
    assert.equal(host.textContent, '', 'Rollback to the loaded release clears the notice');
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
