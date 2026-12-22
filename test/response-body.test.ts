import test from 'node:test';
import assert from 'node:assert/strict';
import { readBytes, readResponseJson, ResponseLimitError } from '../src/http/response-body.ts';
import { CredentialClient } from '../src/credentials/client.ts';
import { publicEndpoint } from '../src/connections/http.ts';

test('remote reads enforce the byte limit across chunks and cancel and unlock on overflow', async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
      },
      cancel() {
        cancelled = true;
      },
    }),
    { headers: { 'Content-Length': '1' } },
  );
  await assert.rejects(readBytes(response, 3), ResponseLimitError);
  assert.equal(cancelled, true);
  assert.equal(response.body?.locked, false);
  assert.equal(await readResponseJson(new Response('"é"'), 4), 'é');
  await assert.rejects(readResponseJson(new Response('"é"'), 3), ResponseLimitError);
});

test('bad JSON, invalid UTF-8 and stream errors never include provider contents', async () => {
  for (const response of [
    new Response('SECRET not json'),
    new Response(new Uint8Array([34, 255, 34])),
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('SECRET'));
        },
      }),
    ),
  ]) {
    await assert.rejects(
      readResponseJson(response, 100),
      (e: unknown) => e instanceof Error && !e.message.includes('SECRET'),
    );
    assert.equal(response.body?.locked, false);
  }
});

test('credential metadata must match the requested group even within one Render workspace', async () => {
  const ownerId = 'tea-' + 'a'.repeat(20);
  let requests = 0;
  const client = new CredentialClient({
    workspaceId: ownerId,
    token: 'test',
    fetch: async () => {
      requests++;
      return Response.json({
        ownerId,
        name: 'expected',
        isDefault: false,
        id: 'sbg-' + 'b'.repeat(20),
      });
    },
  });
  await assert.rejects(client.assertEmptyGroup('sbg-' + 'a'.repeat(20)), {
    code: 'group_ownership',
  });
  assert.equal(requests, 1);
});

test('connector endpoint configuration requires a string and normalizes host suffixes for checks', () => {
  for (const value of [
    ['https://example.com'],
    'https://service.internal./',
    'https://localhost./',
  ])
    assert.throws(() => publicEndpoint(value), { code: 'invalid_endpoint' });
});

test('credential changes recheck authorization after verifying the private group', async () => {
  const ownerId = 'tea-' + 'a'.repeat(20);
  const id = 'sbg-' + 'a'.repeat(20);
  const calls: string[] = [];
  const client = new CredentialClient({
    workspaceId: ownerId,
    token: 'test',
    fetch: async (_url, init) => {
      calls.push(init?.method ?? 'GET');
      return Response.json({ ownerId, name: 'expected', isDefault: false, id });
    },
  });
  await assert.rejects(
    client.change(id, 'expected', { action: 'delete', key: 'example' }, async () => {
      calls.push('authorize');
      throw new Error('Membership revoked');
    }),
    /revoked/,
  );
  assert.deepEqual(calls, ['GET', 'authorize']);
});
