import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {act,createElement,isValidElement} from 'react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {parseHTML} from 'linkedom';
import {transformWithOxc} from 'vite';
import {defaultSlackPreferences,slackPreferences,type SlackSettings} from '../shared/contracts/slack.ts';

const source=(await readFile(new URL('../web/components/slack-settings.tsx',import.meta.url),'utf8')).replace(/^import .*\n/gm,'');
const prelude=`
import React,{useRef,useState} from ${JSON.stringify(import.meta.resolve('react'))};
import {useQuery,useMutation,useQueryClient} from ${JSON.stringify(import.meta.resolve('@tanstack/react-query'))};
import {parseSlackSettings,slackPreferences} from ${JSON.stringify(new URL('../shared/contracts/slack.ts',import.meta.url).href)};
import {isRecord} from ${JSON.stringify(new URL('../shared/contracts/validation.ts',import.meta.url).href)};
let harness;export const configure=value=>{harness=value};
const usePrivateApi=()=>harness.api;
const Icon=()=>null;
const SelectField=props=>{harness.fields[props.label]=props.onChange;return React.createElement('p',null,props.label)};
`;
const {code}=await transformWithOxc(prelude+source,'slack-settings-test.tsx',{jsx:{runtime:'classic'}});
const loaded=await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const configure:unknown=loaded.configure,component:unknown=loaded.SlackSettingsPanel;

test('Slack save acknowledges success across polling, prevents unchanged saves and preserves failed or conflicting edits',async()=>{
 if(typeof configure!=='function'||typeof component!=='function')throw Error('Missing Slack component');
 const render=component;
 const {window,document}=parseHTML('<html><body><main id="root"></main></body></html>');
 const globals=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window,document,IS_REACT_ACT_ENVIRONMENT:true})){
  globals.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,writable:true,configurable:true});
 }
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root');assert.ok(host);const root=createRoot(host);
 const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
 let state:SlackSettings={configured:true,linked:{userId:'U123',linkedAt:1},preferences:{...defaultSlackPreferences(),enabled:true,bots:[{botId:'atlas',alias:'atlas'}]},bots:[{id:'atlas',name:'Atlas',sharedInstructions:'Help'}],deliveries:[]};
 let resolveSave:((value:unknown)=>void)|undefined,rejectSave:((error:Error)=>void)|undefined;
 const writes:unknown[]=[];
 const fields:Record<string,(value:string)=>void>={};
 configure({fields,api:async(path:string,input?:unknown)=>{
  if(path==='/api/slack')return structuredClone(state);
  assert.equal(path,'/api/slack/settings');writes.push(input);
  return new Promise((resolve,reject)=>{resolveSave=resolve;rejectSave=reject});
 }});
 function Harness(){const element:unknown=render();assert.ok(isValidElement(element));return element;}
 const flush=async()=>{await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});};
 const submit=async()=>{const form=host.querySelector('form');assert.ok(form);await act(async()=>{form.dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));});await flush();};
 const button=()=>{const found=[...host.querySelectorAll('button')].find(b=>/^(Save changes|Saving…)$/u.test(b.textContent??''));return found;};
 try{
  await act(async()=>root.render(createElement(QueryClientProvider,{client},createElement(Harness))));await flush();
  assert.equal(button(),undefined);await submit();assert.equal(writes.length,0);
  await act(async()=>fields['Default bot']('atlas'));
  assert.match(host.textContent??'',/Unsaved changes/);await submit();
  assert.match(host.textContent??'',/Saving Slack settings/);assert.ok(host.querySelector('fieldset')?.hasAttribute('disabled'));
  state={...state,preferences:{...slackPreferences(writes[0]),version:1}};
  await act(async()=>resolveSave?.(state.preferences));await flush();
  assert.match(host.textContent??'',/Slack settings saved/);assert.equal(button(),undefined);
  await act(async()=>client.invalidateQueries({queryKey:['slack-settings']}));await flush();
  assert.match(host.textContent??'',/Slack settings saved/);await submit();assert.equal(writes.length,1);
  await act(async()=>fields['Default bot'](''));await submit();
  assert.equal(slackPreferences(writes[1]).version,1,'next save uses acknowledged version');
  await act(async()=>rejectSave?.(new Error('Could not save settings')));await flush();
  assert.match(host.querySelector('[role=alert]')?.textContent??'',/Could not save/);
  assert.match(host.textContent??'',/Unsaved changes/);assert.ok(button()&&!button()?.hasAttribute('disabled'));
  state={...state,preferences:{...state.preferences,version:2}};
  await act(async()=>client.invalidateQueries({queryKey:['slack-settings']}));await flush();
  assert.match(host.textContent??'',/These settings changed elsewhere/);assert.match(host.textContent??'',/Unsaved changes/);
  assert.ok(button()?.hasAttribute('disabled'));await submit();assert.equal(writes.length,2);
 }finally{
  await act(async()=>root.unmount());client.clear();
  for(const [name,descriptor] of globals){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name);}
 }
});

test('Slack linking shows a copyable one-time command, then the linked view once Slack confirms',async()=>{
 if(typeof configure!=='function'||typeof component!=='function')throw Error('Missing Slack component');
 const render=component;
 const {window,document}=parseHTML('<html><body><main id="root"></main></body></html>');
 const copies:string[]=[];let clipboardBlocked=true;
 const globals=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window,document,IS_REACT_ACT_ENVIRONMENT:true,navigator:{clipboard:{writeText:async(text:string)=>{if(clipboardBlocked)throw Error('denied');copies.push(text)}}}})){
  globals.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,writable:true,configurable:true});
 }
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root');assert.ok(host);const root=createRoot(host);
 const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
 const code=`rbs_${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}_${'a'.repeat(64)}`;
 let state:SlackSettings={configured:true,appId:'A123',teamId:'T123',linked:null,preferences:defaultSlackPreferences(),bots:[],deliveries:[]};
 configure({fields:{},api:async(path:string)=>{
  if(path==='/api/slack')return structuredClone(state);
  assert.equal(path,'/api/slack/link');return {code,expiresAt:Date.now()+600000};
 }});
 function Harness(){const element:unknown=render();assert.ok(isValidElement(element));return element;}
 const flush=async()=>{await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});};
 const click=async(label:RegExp)=>{const found=[...host.querySelectorAll('button')].find(b=>label.test(b.textContent??''));assert.ok(found,`missing ${label}`);await act(async()=>{found.dispatchEvent(new window.Event('click',{bubbles:true}));});await flush();};
 try{
  await act(async()=>root.render(createElement(QueryClientProvider,{client},createElement(Harness))));await flush();
  assert.match(host.textContent??'',/Copy your link code.*Open your DM with LottaBots.*Paste the code and press Enter/s);
  assert.equal(host.querySelector('input'),null,'no code until requested');
  assert.match(host.querySelector('a')?.getAttribute('href')??'',/app_redirect\?app=A123&team=T123/);
  await click(/^Get link code$/);
  const field=host.querySelector('input');assert.ok(field);
  let selected=false;Object.assign(field,{select:()=>{selected=true}});
  assert.equal(field.getAttribute('aria-label'),'Your Slack link code');
  assert.match(host.textContent??'',/Works once, until/);
  await click(/^Copy$/);
  assert.match(host.textContent??'',/Press ⌘C or Ctrl\+C/,'blocked clipboard falls back to a selected field');assert.ok(selected);
  clipboardBlocked=false;await click(/^Copy$/);
  assert.deepEqual(copies,[`link ${code}`]);assert.doesNotMatch(host.textContent??'',/Press ⌘C/);assert.match(host.textContent??'',/Copied/);
  state={...state,linked:{userId:'U123',linkedAt:1}};
  await act(async()=>client.invalidateQueries({queryKey:['slack-settings']}));await flush();
  assert.match(host.textContent??'',/Your Slack account is linked/);assert.equal(host.querySelector('[aria-label="Your Slack link code"]'),null);
 }finally{
  await act(async()=>root.unmount());client.clear();
  for(const [name,descriptor] of globals){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name);}
 }
});

test('Connect with Slack opens Slack sign-in, keeps the code as a fallback and explains a failed return',async()=>{
 if(typeof configure!=='function'||typeof component!=='function')throw Error('Missing Slack component');
 const render=component;
 const {window,document}=parseHTML('<html><body><main id="root"></main></body></html>');
 const visits:string[]=[];
 Object.defineProperty(window,'location',{value:{assign:(url:string)=>visits.push(url)},configurable:true});
 const globals=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window,document,IS_REACT_ACT_ENVIRONMENT:true})){
  globals.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,writable:true,configurable:true});
 }
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root');assert.ok(host);let root=createRoot(host);
 const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
 const state:SlackSettings={configured:true,signIn:true,appId:'A123',teamId:'T123',linked:null,preferences:defaultSlackPreferences(),bots:[],deliveries:[]};
 let authorizationUrl='https://slack.com/openid/connect/authorize?state=s';
 const posts:string[]=[];
 configure({fields:{},api:async(path:string)=>{
  if(path==='/api/slack')return structuredClone(state);
  posts.push(path);
  assert.equal(path,'/api/slack/connect');return {authorizationUrl};
 }});
 let failure:string|null=null;
 function Harness(){const element:unknown=render({signInFailure:failure});assert.ok(isValidElement(element));return element;}
 const flush=async()=>{await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});};
 const click=async(label:RegExp)=>{const found=[...host.querySelectorAll('button')].find(b=>label.test(b.textContent??''));assert.ok(found,`missing ${label}`);await act(async()=>{found.dispatchEvent(new window.Event('click',{bubbles:true}));});await flush();};
 const paint=async()=>{await act(async()=>root.render(createElement(QueryClientProvider,{client},createElement(Harness))));await flush();};
 try{
  await paint();
  assert.doesNotMatch(host.textContent??'',/Copy your link code/,'one button instead of three steps');
  await click(/^Connect with Slack$/);
  assert.deepEqual(visits,['https://slack.com/openid/connect/authorize?state=s']);
  authorizationUrl='https://evil.test/authorize';
  await click(/^Connect with Slack$/);
  assert.equal(visits.length,1,'only a Slack URL is ever opened');
  assert.match(host.querySelector('[role="alert"]')?.textContent??'',/did not finish/);
  await click(/^Use a link code instead$/);
  assert.match(host.textContent??'',/Copy your link code/);
  await click(/^Connect with Slack instead$/);
  assert.doesNotMatch(host.textContent??'',/Copy your link code/);
  // A failed return is a fresh page load after Slack's redirect.
  await act(async()=>root.unmount());root=createRoot(host);failure='in_use';await paint();
  assert.match(host.querySelector('[role="alert"]')?.textContent??'',/already linked to another LottaBots account/);
  assert.deepEqual(posts,['/api/slack/connect','/api/slack/connect']);
 }finally{
  await act(async()=>root.unmount());client.clear();
  for(const [name,descriptor] of globals){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name);}
 }
});
