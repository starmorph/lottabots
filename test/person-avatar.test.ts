import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { act, createElement, isValidElement } from 'react';
import { parseHTML } from 'linkedom';
import { transformWithOxc } from 'vite';
import { personPhotoPath } from '../shared/contracts/person-photo.ts';
import type { MultiplayerPerson } from '../shared/contracts/multiplayer.ts';

const original = await readFile(
  new URL('../web/components/person-avatar.tsx', import.meta.url),
  'utf8',
);
const source = original.replace(/^import\s[\s\S]*?;\n/gm, '');
const prelude = `import React,{useState} from ${JSON.stringify(import.meta.resolve('react'))};\nimport {personPhotoUrl} from ${JSON.stringify(new URL('../shared/contracts/person-photo.ts', import.meta.url).href)};\n`;
const { code } = await transformWithOxc(prelude + source, 'person-avatar.tsx', {
  jsx: { runtime: 'classic' },
});
const loaded = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const component: unknown = loaded.PersonAvatar;

test('person avatars preserve initials while loading, on failure and on unlink, then recover for a new photo URL', async () => {
  if (typeof component !== 'function') throw new Error('Missing avatar component');
  const render = component;
  const { window, document } = parseHTML('<html><body><main id="root"></main></body></html>');
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root');
  assert.ok(host);
  const root = createRoot(host);
  let person: MultiplayerPerson = { id: 'alice', label: 'Alice Nguyen' };
  function Harness() {
    const element: unknown = render({ person });
    assert.ok(isValidElement(element));
    return element;
  }
  const paint = async () => {
    await act(async () => root.render(createElement(Harness)));
  };
  try {
    await paint();
    assert.equal(host.textContent, 'AN');
    assert.equal(host.querySelector('img'), null);
    person = { ...person, photoUrl: `${personPhotoPath(person.id, 'a'.repeat(64))}?refresh=1` };
    await paint();
    let img = host.querySelector('img');
    assert.ok(img);
    assert.equal(host.textContent, 'AN');
    assert.equal(img.classList.contains('loaded'), false);
    assert.equal(
      img.getAttribute('referrerpolicy') ?? img.getAttribute('referrerPolicy'),
      'no-referrer',
    );
    assert.equal(img.getAttribute('alt'), '');
    await act(async () => img!.dispatchEvent(new window.Event('load')));
    assert.ok(img.classList.contains('loaded'));
    await act(async () => img!.dispatchEvent(new window.Event('error')));
    assert.equal(host.querySelector('img'), null);
    assert.equal(host.textContent, 'AN');
    person = { ...person, photoUrl: `${personPhotoPath(person.id, 'a'.repeat(64))}?refresh=2` };
    await paint();
    img = host.querySelector('img');
    assert.ok(img);
    assert.equal(img.classList.contains('loaded'), false);
    await act(async () => img!.dispatchEvent(new window.Event('load')));
    assert.ok(img.classList.contains('loaded'));
    person = { id: person.id, label: person.label };
    await paint();
    assert.equal(host.querySelector('img'), null);
    assert.equal(host.textContent, 'AN');
    person = { ...person, photoUrl: 'https://evil.test/track' };
    await paint();
    assert.equal(host.querySelector('img'), null);
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('sidebar account renders the signed-in photo in expanded and compact layouts and keeps controls usable', async () => {
  const accountSource = (
    await readFile(new URL('../web/components/account-controls.tsx', import.meta.url), 'utf8')
  ).replace(/^import[^\n]*\n/gm, '');
  const avatarModule = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  const accountPrelude = `
import React from ${JSON.stringify(import.meta.resolve('react'))};
import {PersonAvatar} from ${JSON.stringify(avatarModule)};
import {personPhotoUrl} from ${JSON.stringify(new URL('../shared/contracts/person-photo.ts', import.meta.url).href)};
let harness; export const configure=value=>{harness=value};
const usePrivateSession=()=>({scope:harness.scope});
const useQuery=options=>{harness.query=options;return {data:harness.photo}};
const Icon=()=>null,Settings=()=>null;
`;
  const transformed = await transformWithOxc(
    accountPrelude + accountSource,
    'account-controls.tsx',
    { jsx: { runtime: 'classic' } },
  );
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(transformed.code).toString('base64')}`
  );
  const configure: unknown = module.configure,
    controls: unknown = module.AccountControls;
  if (typeof configure !== 'function' || typeof controls !== 'function')
    throw new Error('Missing account controls');
  const renderControls = controls;
  const { window, document } = parseHTML('<html><body><main id="root"></main></body></html>');
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root');
  assert.ok(host);
  const root = createRoot(host);
  const path = `${personPhotoPath('me', 'c'.repeat(64))}?refresh=1`;
  let compact = false,
    settings = 0;
  const harness = {
    photo: path as string | null,
    query: undefined as
      | {
          queryFn: (options: { signal: AbortSignal }) => Promise<string | null>;
          refetchInterval: number;
        }
      | undefined,
    scope: {
      identity: { user: { id: 'me', label: 'Alice Nguyen' } },
      json: async (url: string) => {
        assert.equal(url, '/api/account/photo');
        return { photoUrl: harness.photo };
      },
    },
  };
  configure(harness);
  function Harness() {
    const element: unknown = renderControls({
      label: 'Alice Nguyen',
      compact,
      onSettings: () => settings++,
    });
    assert.ok(isValidElement(element));
    return element;
  }
  const paint = () => act(async () => root.render(createElement(Harness)));
  try {
    await paint();
    assert.equal(host.querySelector('img')?.getAttribute('src'), path);
    assert.match(host.textContent ?? '', /Alice Nguyen/);
    assert.ok(harness.query);
    assert.equal(await harness.query.queryFn({ signal: new AbortController().signal }), path);
    assert.equal(harness.query.refetchInterval, 60_000);
    compact = true;
    await paint();
    assert.ok(host.querySelector('.roster-footer-compact img'));
    assert.equal(host.querySelector('.account-label')?.getAttribute('aria-label'), 'Alice Nguyen');
    await act(async () => {
      host
        .querySelector('button[aria-label="Settings"]')
        ?.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    assert.equal(settings, 1);
    // Connections moved into Settings → Hub; the footer keeps a single settings entry point.
    assert.equal(host.querySelector('button[aria-label="Connections"]'), null);
    harness.photo = null;
    await paint();
    assert.equal(host.querySelector('img'), null);
    assert.equal(host.querySelector('.people-initial')?.textContent, 'AN');
    assert.equal(await harness.query.queryFn({ signal: new AbortController().signal }), null);
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
