import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelCredentials, validateModelAuthConfig } from '../src/providers/credentials.ts';
import { createModelClient, authenticatedModelFetch } from '../src/providers/model.ts';
import { executeOpenAIComputer, desktopActions } from '../src/providers/computer.ts';
import { inspectProjectedIdentity, verifyOpenAIIdentity } from '../src/providers/identity-diagnostics.ts';
import { availableTools, buildSystemPrompt, runAgent } from '../src/agent.ts';

const env = () => ({ MODEL_PROVIDER: 'openai', MODEL_AUTH_MODE: 'workload-identity', RENDER: 'true',
  OPENAI_IDENTITY_PROVIDER_ID: 'idp_fake', OPENAI_SERVICE_ACCOUNT_ID: 'svc_fake', OPENAI_IDENTITY_TOKEN_FILE: '/fake/projected/token' });
const auth = () => ({ getHeaders: async () => ({ Authorization: 'Bearer fake-access' }), invalidate() {} });
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const outputText = text => ({ type: 'message', id: 'msg_fake', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }] });
const functionCall = (name = 'list_artifacts', input = {}) => ({ type: 'function_call', id: 'fc_fake', call_id: 'call_fake',
  name, arguments: JSON.stringify(input), status: 'completed' });
const computerCall = actions => ({ type: 'computer_call', id: 'cu_fake', call_id: 'call_computer', status: 'completed', actions });
function response(output, status = 'completed') {
  const event = { type: `response.${status}`, response: { id: 'resp_fake', model: 'gpt-6.1-sol', status, output,
    ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } };
  return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}
const client = fetch => createModelClient({ env: env(), credentials: auth(), fetch });
const request = (messages = [user('Hello')], tools = []) => ({ messages, tools, system: 'Help the user.', taskId: 'task-test' });

test('SDK exposes text deltas before response completion without exposing reasoning or tool arguments',async()=>{
  let controller,completed=false;
  const encode=event=>new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  const stream=new ReadableStream({start(c){controller=c;}});
  const seen=[];
  const model=client(async()=>new Response(stream,{headers:{'content-type':'text/event-stream'}}));
  const result=model({...request(),onTextDelta:async delta=>{
    assert.equal(completed,false);seen.push(delta);
    if(seen.length===1){
      controller.enqueue(encode({type:'response.output_text.delta',item_id:'msg_fake',output_index:0,content_index:0,delta:' world'}));
    }else{
      completed=true;
      controller.enqueue(encode({type:'response.completed',response:{id:'resp_fake',model:'gpt-6.1-sol',status:'completed',output:[outputText('Hello world')],usage:{input_tokens:1,output_tokens:2,total_tokens:3}}}));
      controller.close();
    }
  }});
  controller.enqueue(encode({type:'response.created',response:{id:'resp_fake',model:'gpt-6.1-sol',status:'in_progress',output:[]}}));
  controller.enqueue(encode({type:'response.output_item.added',output_index:0,item:{...outputText(''),status:'in_progress',content:[]}}));
  controller.enqueue(encode({type:'response.content_part.added',item_id:'msg_fake',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}}));
  controller.enqueue(encode({type:'response.reasoning_summary_text.delta',item_id:'rs_fake',output_index:1,summary_index:0,delta:'PRIVATE-REASONING'}));
  controller.enqueue(encode({type:'response.output_text.delta',item_id:'msg_fake',output_index:0,content_index:0,delta:'Hello'}));
  const answer=await result;
  assert.deepEqual(seen,['Hello',' world']);assert.equal(answer.content[0].text,'Hello world');
});

test('OpenAI configuration requires projected identity and ignores static API keys', async () => {
  assert.deepEqual(validateModelAuthConfig(env()), { provider: 'openai', mode: 'workload-identity' });
  assert.throws(() => validateModelAuthConfig({ MODEL_PROVIDER: 'openai', OPENAI_API_KEY: 'static-secret' }), /incomplete/);
  assert.throws(() => validateModelAuthConfig({ ...env(), MODEL_AUTH_MODE: 'api-key' }), /fallback/);
  assert.throws(() => validateModelAuthConfig({ ...env(), OPENAI_IDENTITY_TOKEN: 'inline-secret' }), /platform-managed/);
  let exchanges = 0, clock = 0, source = 'first.fake.jwt';
  const credentials = createModelCredentials({ env: { ...env(), OPENAI_API_KEY: 'never-used' }, now: () => clock,
    readToken: async () => source, fetch: async (url, init) => {
      exchanges++;
      assert.equal(url, 'https://auth.openai.com/oauth/token');
      assert.equal(init.redirect, 'error');
      assert.deepEqual(JSON.parse(init.body), { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', subject_token: source,
        identity_provider_id: 'idp_fake', service_account_id: 'svc_fake' });
      return Response.json({ access_token: `access-${exchanges}`, token_type: 'Bearer', expires_in: 300 });
    } });
  const headers = await Promise.all([credentials.getHeaders(), credentials.getHeaders()]);
  assert.equal(exchanges, 1); assert.equal(headers[0].Authorization, 'Bearer access-1');
  clock = 270_000; source = 'rotated.fake.jwt';
  assert.equal((await credentials.getHeaders()).Authorization, 'Bearer access-2');
});

test('transport rejects wrong origins and redacts failures, without 401 or 429 retries', async () => {
  for (const status of [401, 429, 500]) {
    let calls = 0, invalidated = 0;
    const credentials = { ...auth(), invalidate() { invalidated++; } };
    const model = createModelClient({ env: env(), credentials, fetch: async (_url, init) => {
      calls++; assert.equal(init.headers.get('authorization'), 'Bearer fake-access');
      assert.equal(init.headers.has('x-api-key'), false); assert.equal(init.redirect, 'error');
      return new Response('SECRET-UPSTREAM-ECHO', { status });
    } });
    await assert.rejects(model(request()), error => {
      assert.doesNotMatch(error.stack, /SECRET|fake-access|projected/); assert.equal(error.cause, undefined); return true;
    });
    assert.equal(calls, 1); assert.equal(invalidated, status === 401 ? 1 : 0);
  }
  const transport = authenticatedModelFetch({ provider: 'openai', credentials: auth(), fetch: () => assert.fail('Network must not run') });
  await assert.rejects(transport('https://evil.example/v1/responses', { method: 'POST' }));
});

test('debug model failures retain HTTP status and request ID without body, credentials or cross-request contamination',async()=>{
  const model=client(async(_url,init)=>{
    const slow=JSON.parse(init.body).input[0].content[0].text==='slow';
    if(slow)await new Promise(resolve=>setTimeout(resolve,15));
    return new Response('SECRET-UPSTREAM-BODY',{status:slow?429:400,headers:{'x-request-id':slow?'req_slow':'req_fast'}});
  });
  const reports=[[],[]];
  await Promise.all(['slow','fast'].map((prompt,index)=>assert.rejects(model({...request([user(prompt)]),onDiagnostic:report=>{reports[index].push(report);}}))));
  assert.equal(reports[0][0].httpStatus,429);assert.equal(reports[0][0].code,'model_rate_limit');assert.equal(reports[0][0].requestId,'req_slow');
  assert.equal(reports[1][0].httpStatus,400);assert.equal(reports[1][0].code,'model_rejected');assert.equal(reports[1][0].requestId,'req_fast');
  assert.doesNotMatch(JSON.stringify(reports),/SECRET|fake-access|Bearer|projected/);
});

test('TanStack handles text and image/PDF input with store disabled and no computer for chat', async () => {
  let body;
  const model = client(async (_url, init) => { body = JSON.parse(init.body); return response([outputText('Hello!')]); });
  const messages = [user('Describe these')];
  messages[0].content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
    { type: 'document', title: 'notes.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjcK' } });
  const result = await model(request(messages, availableTools({})));
  assert.equal(result.content[0].text, 'Hello!'); assert.equal(result.stop_reason, 'end_turn');
  assert.equal(body.store, false); assert.equal(body.max_output_tokens, 4096);
  assert.equal(body.parallel_tool_calls, false);
  assert.equal(body.tools.some(t => t.type === 'computer'), false);
  assert.equal(body.tools.some(t => t.name === 'start_computer'), false);
  assert.equal(body.input[0].content[1].image_url, 'data:image/png;base64,aW1hZ2U=');
  assert.equal(body.input[0].content[2].type, 'input_file');
  assert.equal(body.input[0].content[2].filename, 'notes.pdf');
});

test('SDK preserves function calls and encrypted reasoning on the next turn without cross-task history', async () => {
  const requests = [];
  const model = client(async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return requests.length === 1 ? response([{ type: 'reasoning', id: 'rs_fake', summary: [], encrypted_content: 'opaque' }, functionCall()])
      : response([outputText('Done')]);
  });
  const messages = [user('List files')];
  const first = await model(request(messages, availableTools({})));
  assert.deepEqual(first.content[0], { type: 'tool_use', name: 'list_artifacts', id: 'call_fake', input: {} });
  messages.push({ role: 'assistant', content: first.content, modelMessages: first.modelMessages },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_fake', content: [{ type: 'text', text: '[]' }] }] });
  await model(request(messages, availableTools({})));
  assert.ok(requests[1].input.some(item => item.type === 'reasoning' && item.encrypted_content === 'opaque'));
  assert.ok(requests[1].input.some(item => item.type === 'function_call_output' && item.call_id === 'call_fake'));
  await model(request([user('Another bot task')]));
  assert.equal(JSON.stringify(requests[2].input).includes('List files'), false);
  assert.equal(JSON.stringify(requests[2].input).includes('opaque'), false);
});

test('incomplete responses and interrupted streams never yield executable calls', async () => {
  await assert.rejects(client(async () => response([functionCall()], 'incomplete'))(request()), /incomplete/);
  await assert.rejects(client(async () => new Response('data: {"type":"response.created"}\n\n', {
    headers: { 'content-type': 'text/event-stream' } }))(request()), /incomplete/);
});

test('SDK computer batch reaches existing agent fences and returns a native screenshot observation', async () => {
  const requests = [], actions = [];
  const model = client(async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return requests.length === 1 ? response([computerCall([{ type: 'click', button: 'left', x: 20, y: 30 },
      { type: 'type', text: 'query' }, { type: 'keypress', keys: ['ENTER'] }])]) : response([outputText('Done')]);
  });
  const state = { mode: 'agent', epoch: 3, prompt: 'Search', enabledTools: ['computer'], desktop: { status: 'ready' } };
  const result = await runAgent({ getState: async () => state, event: async () => {}, tool: () => assert.fail('No team tools'),
    action: async (input, epoch) => { assert.equal(epoch, 3); actions.push(input); return input.action === 'screenshot' ? { jpeg: 'aW1hZ2U=' } : { text: 'OK' }; },
    modelRequest: (messages, current) => model({ messages, system: buildSystemPrompt(current), tools: availableTools(current) }) });
  assert.equal(result, 'Done');
  assert.deepEqual(actions.filter(a => a.action !== 'screenshot').map(a => a.action), ['left_click', 'type', 'key']);
  assert.equal(requests[0].tools.some(t => t.type === 'computer'), true);
  assert.ok(requests[1].input.some(item => item.type === 'computer_call_output' && item.output.detail === 'original'));
});

test('takeover between batch actions stops further input and does not retry partial batches', async () => {
  let epoch = 1; const seen = [];
  const call = { id: 'c1', input: { actions: [{ type: 'click', button: 'left', x: 1, y: 1 }, { type: 'type', text: 'do not type' }] } };
  await assert.rejects(executeOpenAIComputer({ call, epoch: 1, getState: async () => ({ mode: 'agent', epoch }),
    action: async input => { seen.push(input); epoch++; } }), /not retried/);
  assert.deepEqual(seen.map(a => a.action), ['left_click']);
});

test('pending safety checks and invalid batch tails reject before any side effect', async () => {
  for (const input of [
    { actions: [{ type: 'click', button: 'left', x: 1, y: 1 }], pending_safety_checks: [{ id: 'check', code: 'malicious_instructions', message: 'review' }] },
    { actions: [{ type: 'click', button: 'left', x: 1, y: 1 }, { type: 'move', x: 1280, y: 1 }] },
    { actions: [{ type: 'drag', path: [{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }] }] },
  ]) await assert.rejects(executeOpenAIComputer({ call: { id: 'call', input }, epoch: 1,
    getState: async () => ({ mode: 'agent', epoch: 1 }), action: () => assert.fail('No side effects') }));
  assert.deepEqual(desktopActions({ type: 'keypress', keys: ['CTRL', 'L'] }), [{ action: 'key', text: 'ctrl+l' }]);
  assert.equal(desktopActions({ type: 'scroll', x: 5, y: 5, scroll_x: 0, scroll_y: 1500 }).length, 2);
});

test('identity verification exchanges once and never exposes credentials or upstream failures', async () => {
  let calls = 0;
  assert.deepEqual(await verifyOpenAIIdentity({ env: env(), readToken: async () => 'SECRET.jwt.assertion',
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, 'https://auth.openai.com/oauth/token');
      assert.equal(JSON.parse(init.body).subject_token, 'SECRET.jwt.assertion');
      return Response.json({ access_token: 'SECRET-access', token_type: 'Bearer', expires_in: 300 });
    } }), { ok: true, provider: 'openai' });
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(verifyOpenAIIdentity({ env: env(), readToken: async () => 'SECRET.jwt.assertion',
    fetch: async () => { calls++; return Response.json({ error: 'SECRET-upstream' }, { status: 403 }); } }), error => {
    assert.match(error.message, /identity verification failed/);
    assert.doesNotMatch(error.stack, /SECRET|projected\/token/);
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(calls, 1);
  await assert.rejects(verifyOpenAIIdentity({ env: { ...env(), MODEL_PROVIDER: 'anthropic' },
    fetch: () => assert.fail('No request for another provider') }));
});

test('projected identity diagnostic reveals only allowlisted claims and sanitizes errors', async () => {
  const iss = 'https://oidc.render.com/tea-test';
  const claims = { iss, aud: 'api.openai.com', sub: 'actual-workflow-subject', exp: 200,
    secret: 'never-return-this', extra: { credential: 'never-return-this' } };
  const jwt = value => `e30.${Buffer.from(JSON.stringify(value)).toString('base64url')}.signature`;
  assert.deepEqual(await inspectProjectedIdentity({ expectedIssuer: iss, env: env(), now: () => 100_000,
    readToken: async () => jwt(claims) }), { iss, aud: 'api.openai.com', sub: 'actual-workflow-subject' });
  for (const invalid of [{ ...claims, aud: 'https://api.openai.com' }, { ...claims, exp: 1 }, { ...claims, iss: `${iss}-wrong` }]) {
    await assert.rejects(inspectProjectedIdentity({ expectedIssuer: iss, env: env(), now: () => 100_000,
      readToken: async () => jwt(invalid) }), error => {
      assert.doesNotMatch(error.stack, /never-return|signature|projected\/token/); return true;
    });
  }
});

function anthropicResponse(blocks) {
  const events = [{ type: 'message_start', message: { id: 'msg_claude', type: 'message', role: 'assistant',
    model: 'claude-sonnet-4-6', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } }];
  blocks.forEach((block, index) => {
    events.push({ type: 'content_block_start', index, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } });
    events.push({ type: 'content_block_delta', index, delta: block.type === 'text'
      ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: blocks.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }, { type: 'message_stop' });
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

test('Anthropic also uses TanStack and keeps media, tools, and bearer auth on the shared boundary', async () => {
  const requests = [];
  const model = createModelClient({ env: { MODEL_PROVIDER: 'anthropic', ANTHROPIC_MODEL: 'claude-sonnet-4-6', ANTHROPIC_API_KEY: 'local-config-only' },
    credentials: auth(), fetch: async (url, init) => {
      assert.equal(new URL(url).origin, 'https://api.anthropic.com');
      assert.equal(init.headers.get('authorization'), 'Bearer fake-access');
      assert.equal(init.headers.has('x-api-key'), false);
      requests.push(JSON.parse(init.body));
      return requests.length === 1 ? anthropicResponse([{ type: 'tool_use', id: 'call_claude', name: 'list_artifacts', input: {} }])
        : anthropicResponse([{ type: 'text', text: 'Done with Claude' }]);
    } });
  const messages = [user('List the files')];
  const first = await model(request(messages, availableTools({ enabledTools: ['computer'], desktop: { status: 'ready' } })));
  assert.equal(first.content[0].name, 'list_artifacts');
  assert.equal(requests[0].tools.find(t => t.name === 'computer').type, 'computer_20251124');
  assert.equal(requests[0].max_tokens, 4096);
  messages.push({ role: 'assistant', content: first.content, modelMessages: first.modelMessages },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_claude', content: [{ type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } }] }] });
  const result = await model(request(messages, availableTools({})));
  assert.equal(result.content[0].text, 'Done with Claude');
  assert.equal(requests[1].messages.at(-1).content[0].tool_use_id, 'call_claude');
});


test('computer key labels do not introduce implicit Shift into desktop shortcuts', () => {
  for (const key of ['L', 'A', 'C', 'V', 'T']) {
    assert.deepEqual(desktopActions({ type: 'keypress', keys: ['CTRL', key] }),
      [{ action: 'key', text: `ctrl+${key.toLowerCase()}` }]);
  }
  assert.deepEqual(desktopActions({ type: 'keypress', keys: ['CTRL', 'SHIFT', 'T'] }),
    [{ action: 'key', text: 'ctrl+shift+t' }]);
  assert.deepEqual(desktopActions({ type: 'keypress', keys: ['F5'] }),
    [{ action: 'key', text: 'F5' }]);
});
