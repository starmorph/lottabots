import test from 'node:test';
import assert from 'node:assert/strict';
import { McpClient, compileTool } from '../src/connections/mcp.ts';
import { isPublicAddress, publicEndpoint, readJson } from '../src/connections/http.ts';

test('connector network policy rejects private, mapped and transitional addresses and unsafe URLs',()=>{
  for(const ip of ['127.0.0.1','10.0.0.1','100.64.0.1','169.254.169.254','172.16.0.1','192.168.1.1','198.18.0.1','::1','::ffff:127.0.0.1','2001::1234','2001:2::1','2001:db8::1','2002:7f00:1::','64:ff9b::127.0.0.1','fc00::1','fe80::1'])assert.equal(isPublicAddress(ip),false,ip);
  for(const ip of ['8.8.8.8','1.1.1.1','2001:4860:4860::8888','2606:4700:4700::1111'])assert.equal(isPublicAddress(ip),true,ip);
  for(const url of ['http://example.com','https://user:pass@example.com','https://127.1','https://2130706433','https://[::ffff:127.0.0.1]','https://example.com/?token=secret','https://example.com/#secret','https://localhost','https://app.internal'])assert.throws(()=>publicEndpoint(url));
});

test('MCP SSE accepts CRLF split between chunks and does not replay incomplete requests',async()=>{
  let calls=0;
  const fetch=async(_url,init)=>{
    const req=JSON.parse(init.body);calls++;
    const result=req.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}}}:{content:[{type:'text',text:'read'}]};
    if(req.method==='notifications/initialized')return new Response(null,{status:202});
    const chunks=[`data: ${JSON.stringify({jsonrpc:'2.0',id:req.id,result})}\r`,'\n\r','\n'];
    return new Response(new ReadableStream({start(controller){for(const s of chunks)controller.enqueue(new TextEncoder().encode(s));controller.close();}}),{headers:{'content-type':'text/event-stream'}});
  };
  const client=new McpClient({endpoint:'https://tools.example/mcp',fetch});await client.initialize();assert.equal((await client.callTool('read',{})).content[0].text,'read');assert.equal(calls,3);
  client.fetch=async()=>{calls++;return new Response('data: {"id":4}\n\n',{headers:{'content-type':'text/event-stream'}});};
  await assert.rejects(client.callTool('read',{}),error=>error.code==='outcome_unknown');assert.equal(calls,4);
});

test('MCP schema IDs are isolated, read effects survive normalized projection, and async schemas are rejected',async()=>{
  const raw={name:'read',inputSchema:{$id:'https://schemas.example/read',type:'object'},annotations:{readOnlyHint:true}};
  const first=await compileTool(raw),second=await compileTool(structuredClone(raw));assert.equal(first.effect,'read');assert.equal(second.effect,'read');
  assert.equal(await first.validateInput({}),true);
  await assert.rejects(compileTool({...raw,inputSchema:{$async:true,type:'object'}}),error=>error.code==='invalid_tools');
});

test('bounded remote JSON parser rejects oversized and invalid content without leaking it',async()=>{
  await assert.rejects(readJson(new Response('secret-not-json')),error=>!error.message.includes('secret'));
  await assert.rejects(readJson(Response.json({secret:'x'.repeat(100)}),{maxBytes:20}),/too large/);
});


test('MCP rejection reports only the request stage and HTTP status without retrying', async () => {
  let calls = 0;
  const client = new McpClient({endpoint: 'https://tools.example/mcp', fetch: async () => {
    calls++;
    return new Response('SECRET_PROVIDER_BODY', {status: 400});
  }});
  await assert.rejects(client.initialize(), error => error.code === 'outcome_unknown' && error.message.includes('initialization (HTTP 400)') && !error.message.includes('SECRET'));
  assert.equal(calls, 1);
});
