import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement, isValidElement, act } from 'react';
import { parseHTML } from 'linkedom';
import { transformWithOxc } from 'vite';
import { BOT_TEMPLATES } from '../shared/contracts/bot-templates.ts';
const source = (
  await readFile(new URL('../web/components/bot-dialog.tsx', import.meta.url), 'utf8')
).replace(/^import .*\n/gm, '');
const local = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
const prelude = `
import React,{useId,useRef,useState} from ${JSON.stringify(import.meta.resolve('react'))};
import {BOT_TEMPLATES} from ${local('../shared/contracts/bot-templates.ts')};
import {normalizeBotProfile} from ${local('../shared/contracts/bot-profile.ts')};
import {BOT_INSTRUCTIONS_MAX_LENGTH,botInstructionsWarning} from ${local('../shared/contracts/bot-instructions.ts')};
import {defaultAvatar} from ${local('../shared/contracts/avatar.ts')};
import {assertAvailableToolSelection} from ${local('../shared/contracts/tool-catalog.ts')};
let harness;export const configure=value=>{harness=value};
const usePrivateSession=()=>({scope:{assertActive(){},json:async(path,body)=>{harness.calls.push({path,body});return {id:'created'}}}});
const useQuery=()=>({data:['web_search']}),useQueryClient=()=>({fetchQuery:async()=>['web_search'],invalidateQueries:async()=>{}});
const useMutation=options=>{const mutate=async()=>{const result=await options.mutationFn();await options.onSuccess?.(result)};harness.save=mutate;return {isPending:false,mutate}};
const useModelSettings=()=>({data:{}}),useModelCatalog=()=>({}),modelLabel=()=>'',parseToolCatalogIds=()=>[],LEGACY_CORE_TOOLS=[];
const Modal=({children,title})=>React.createElement('section',null,React.createElement('h2',null,title),children),LoadingLabel=({children})=>children;
const Avatar=()=>null,Icon=()=>null,AvatarComposer=()=>null,BotAccessSettings=()=>null,AgentPluginPicker=()=>null,BotPermissions=()=>null,BotAutomations=()=>null;
const BotProvider=()=>null;
const ModelFields=({onChange})=>React.createElement('button',{type:'button',onClick:()=>onChange({provider:'openai',model:'gpt-6.1-sol'})},'Choose test model');
const BotToolSettings=({onChange})=>React.createElement('button',{type:'button',onClick:()=>onChange(['web_search'])},'Enable test tool');
const BotIcon=()=>null,BrainCircuit=()=>null,ShieldCheck=()=>null,Activity=()=>null,Pencil=()=>null,Plug=()=>null,UsersRound=()=>null,Hand=()=>null,Zap=()=>null,ChevronLeft=()=>null;
class ApiError extends Error {}
`;
const { code } = await transformWithOxc(prelude + source, 'bot-template-picker.tsx', {
  jsx: { runtime: 'classic' },
});
const loaded = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const configure: unknown = loaded.configure,
  render: unknown = loaded.BotDialog;
test('new bot templates remain visible, populate editable fields, and never publish or grant access', async () => {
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
  const harness: {
    calls: Array<{ path: string; body: Record<string, unknown> }>;
    save: null | (() => Promise<void>);
  } = { calls: [], save: null };
  let existingBot: { id: string; name: string; instructions: string } | undefined;
  try {
    if (typeof configure !== 'function' || typeof render !== 'function')
      throw new Error('Missing dialog');
    configure(harness);
    const renderDialog = render;
    function Harness() {
      const element: unknown = renderDialog({ bot: existingBot, onClose() {} });
      assert.ok(isValidElement(element));
      return element;
    }
    await act(async () => root.render(createElement(Harness)));
    assert.deepEqual(
      BOT_TEMPLATES.map((template) => template.label),
      ['Personal', 'Onboarding', 'Bot builder', 'Public Comms', 'VP Product'],
    );
    assert.equal(host.querySelectorAll('.bot-template-option').length, BOT_TEMPLATES.length);
    assert.match(host.textContent ?? '', /Every bot starts private/);
    const container = host;
    async function clickLabel(label: string) {
      const button: Element | undefined = [...container.querySelectorAll('button')].find((item) =>
        item.textContent?.includes(label),
      );
      assert.ok(button);
      await act(async () => button.dispatchEvent(new window.Event('click', { bubbles: true })));
    }
    await clickLabel('Configure model and tools');
    await clickLabel('Choose test model');
    await clickLabel('Tools & access');
    await clickLabel('Enable test tool');
    await clickLabel('General');
    for (const template of BOT_TEMPLATES) {
      const option: Element | undefined = [
        ...host.querySelectorAll('button.bot-template-option'),
      ].find((button) => button.querySelector('strong')?.textContent === template.label);
      assert.ok(option);
      await act(async () => option.dispatchEvent(new window.Event('click', { bubbles: true })));
      assert.equal(
        host.querySelectorAll('.bot-template-option').length,
        BOT_TEMPLATES.length,
        'choices remain visible after selection',
      );
      assert.equal(option.getAttribute('aria-pressed'), 'true');
      const nameInput: HTMLInputElement | null = host.querySelector('input');
      const instructionInput: HTMLTextAreaElement | null = host.querySelector('textarea');
      assert.ok(nameInput);
      assert.ok(instructionInput);
      assert.equal(nameInput.value, template.profile.name);
      assert.equal(instructionInput.value, template.profile.instructions);
      assert.equal(nameInput.disabled, false);
      assert.equal(instructionInput.disabled, false);
      if (template.audience === 'company')
        assert.match(
          host.textContent ?? '',
          /After creating this bot, open Bot settings → Access & collaboration/,
        );
      else assert.equal(host.querySelector('.bot-template-sharing'), null);
    }
    assert.equal(harness.calls.length, 0, 'choosing templates has no server side effects');
    assert.ok(harness.save);
    await act(async () => harness.save?.());
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.calls[0].path, '/api/bots');
    assert.equal(harness.calls[0].body.name, 'VP Product');
    assert.deepEqual(harness.calls[0].body.enabledTools, ['web_search']);
    assert.deepEqual(harness.calls[0].body.modelSelection, {
      provider: 'openai',
      model: 'gpt-6.1-sol',
    });
    assert.equal(harness.calls[0].body.templateId, 'vp-product');
    for (const field of ['visibility', 'policy', 'members', 'company'])
      assert.equal(field in harness.calls[0].body, false);
    existingBot = { id: 'long-guide', name: 'Long guide', instructions: 'x'.repeat(24_000) };
    await act(async () => root.render(createElement(Harness, { key: 'existing-long-guide' })));
    const longInput = host.querySelector('textarea');
    assert.equal(longInput?.getAttribute('maxLength'), '24000');
    assert.match(host.textContent ?? '', /Long instructions: 24,000 \/ 24,000/);
    assert.ok(longInput?.getAttribute('aria-describedby'));
    await act(async () => harness.save?.());
    assert.equal(harness.calls[1].path, '/api/bots/long-guide/settings');
    assert.equal(
      harness.calls[1].body.instructions,
      existingBot.instructions,
      'warning does not block or truncate saving',
    );
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
