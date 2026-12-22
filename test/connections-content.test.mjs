import test from 'node:test';
import assert from 'node:assert/strict';
import { connectorImages } from '../src/connections/content.ts';

test('connector image adapter rejects unsupported, oversized and malformed blocks without fetching URLs',async()=>{
  for(const block of [
    {type:'image',mimeType:'image/svg+xml',data:'PHN2Zz4='},
    {type:'image',mimeType:'image/png',data:'https://private.example/image.png'},
    {type:'image',mimeType:'image/png',data:'AAAA'.repeat(250001)},
    {type:'image',mimeType:'image/png',data:'not base64'},
  ])await assert.rejects(connectorImages([block]),error=>error.code==='invalid_result');
  await assert.rejects(connectorImages(Array(5).fill({type:'image'})),error=>error.code==='invalid_result');
  assert.deepEqual(await connectorImages([{type:'resource_link',uri:'https://private.example/file'}]),[]);
});
