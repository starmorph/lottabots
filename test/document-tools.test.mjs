import test from 'node:test';
import assert from 'node:assert/strict';
import {fileWorker} from '../src/files/worker-client.ts';
import {readWebpage} from '../src/web/read-page.ts';
import {zipSync,strToU8} from 'fflate';

for(const format of ['docx','xlsx','pptx'])test(`${format}: generated document can be read back with its content preview`,async()=>{
  const input={kind:'create',format,title:'Example report',paragraphs:['Hello world','Second paragraph'],sheets:[{name:'Results',rows:[['Name','Count'],['Alpha',42],['=not a formula',true]]}],slides:[{title:'Hello world',bullets:['First point','Second point']}]};
  const document=await fileWorker(input);assert.match(document.preview,/Hello world|Alpha/);
  const result=await fileWorker({kind:'read',bytes:Buffer.from(document.base64,'base64')});
  assert.match(result.text,format==='xlsx'?/A2: Alpha.*B2: 42/s:/Hello world/);
  if(format==='xlsx')assert.match(result.text,/=not a formula/);
});
test('Office parsing rejects oversized archives and entity declarations',async()=>{
  for(const bytes of [zipSync({'word/document.xml':strToU8('<!DOCTYPE x [<!ENTITY x SYSTEM "file:///etc/passwd">]><w:p>&x;</w:p>')}),zipSync({'word/document.xml':new Uint8Array(8_000_001)})]){
    await assert.rejects(fileWorker({kind:'read',bytes}),/Unable to process/);
  }
});
test('page reading extracts text and links without executing scripts',async()=>{
  const result=await readWebpage({url:'https://example.com/article'},{fetch:async(url,init)=>{
    assert.equal(init.redirect,'error');assert.equal(new Headers(init.headers).has('authorization'),false);
    return new Response('<html><head><title>Article</title></head><body><article><h1>Hello</h1><p>Useful content.</p><a href="/source">Source</a><script>SECRET_SCRIPT</script></article></body></html>',{headers:{'content-type':'text/html'}});
  }});
  assert.match(result.text,/Useful content/);assert.doesNotMatch(result.text,/SECRET_SCRIPT/);assert.equal(result.links[0].url,'https://example.com/source');
});
test('page reader blocks private addresses, redirects, non-text content and large bodies',async()=>{
  for(const url of ['https://127.0.0.1/','https://10.0.0.1/','https://[::1]/','file:///etc/passwd','https://user:password@example.com/'])await assert.rejects(readWebpage({url}));
  for(const response of [new Response('',{status:302,headers:{location:'https://127.0.0.1/'}}),new Response('pdf',{headers:{'content-type':'application/pdf'}}),new Response('x'.repeat(1_000_001),{headers:{'content-type':'text/plain'}})])await assert.rejects(readWebpage({url:'https://example.com'},{fetch:async()=>response}));
});
