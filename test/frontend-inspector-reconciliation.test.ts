import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseHTML } from 'linkedom';
import { act, isValidElement } from 'react';
import { transformWithOxc } from 'vite';

void test('switching bots replaces the overview instead of accumulating schedule cards', async () => {
  // Compile the actual sibling arrangement from the workspace. Testing either card alone
  // misses collisions between their keys. Leaf stand-ins keep this a DOM reconciliation
  // test with no credentials, network, desktop, or model dependencies.
  const workspace = await readFile(
    new URL('../web/components/workspace-page.tsx', import.meta.url),
    'utf8',
  );
  const overview = workspace.match(/<>\s*<BotSchedule\b[\s\S]*?<\/>/)?.[0];
  assert.ok(
    overview,
    'Locate the workspace overview JSX; update this seam if its composition moves.',
  );
  const require = createRequire(import.meta.url);
  const reactUrl = pathToFileURL(require.resolve('react')).href;
  const { code } = await transformWithOxc(
    `
    import React from ${JSON.stringify(reactUrl)};
    function BotSchedule({bot}:{bot:{id:string;name:string}}) { return <section className="bot-schedule">{bot.name}</section> }
    function ComputerPreview({bot}:{bot:{id:string;name:string}}) { return <button className="computer-preview">{bot.name}</button> }
    function InspectorBotResources({bot}:{bot:{id:string;name:string}}) { return <section className="bot-resources">{bot.name}</section> }
    function RecentActivity({bot}:{bot:{id:string;name:string}}) { return <section className="recent-activity">{bot.name}</section> }
    const computer = false, openComputer = () => {}, setDialog = () => {}, mutate = async () => {};
    export function renderOverview(bot:{id:string;name:string}) { return ${overview} }
  `,
    'inspector-reconciliation.tsx',
    { jsx: { runtime: 'classic' } },
  );
  const module: unknown = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
  );
  function isRenderer(value: unknown): value is (bot: { id: string; name: string }) => unknown {
    return typeof value === 'function';
  }
  assert.ok(module && typeof module === 'object' && 'renderOverview' in module);
  const { renderOverview } = module;
  assert.ok(isRenderer(renderOverview), 'Missing overview renderer');

  const { window, document } = parseHTML('<html><body><main id="root"></main></body></html>');
  const globals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root');
  assert.ok(host);
  const root = createRoot(host);
  try {
    for (const name of ['Bot builder', 'Acknowledgement UX check', 'Data', 'Bot builder', 'Data']) {
      const element: unknown = renderOverview({ id: name, name });
      assert.ok(isValidElement(element));
      await act(async () => root.render(element));
      for (const selector of [
        '.bot-schedule',
        '.computer-preview',
        '.recent-activity',
        '.bot-resources',
      ]) {
        assert.equal(
          host.querySelectorAll(selector).length,
          1,
          `${selector} after selecting ${name}`,
        );
        assert.equal(host.querySelector(selector)?.textContent, name);
      }
    }
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
