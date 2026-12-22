import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { validateSchema, validateValue } from '../src/connections/schema.ts';

test('isolated schema validation handles required properties, patterns and structured output', async () => {
  const schema = { type: 'object', properties: { title: { type: 'string', pattern: '^[a-z]{1,12}$' } }, required: ['title'], additionalProperties: false };
  await validateSchema(schema);
  assert.equal(await validateValue(schema, { title: 'hello' }), true);
  assert.equal(await validateValue(schema, {}), false);
  assert.equal(await validateValue(schema, { title: 'INVALID' }), false);
  assert.equal(await validateValue(schema, { title: 'valid', extra: true }), false);
  assert.equal(await validateValue(false, {}), false);
  const reused = { type: 'string' };
  await validateSchema({ type: 'object', properties: { first: reused, second: reused } });
});

test('schema IDs cannot collide across workers', async () => {
  const id = 'https://untrusted.example/schema';
  assert.equal(await validateValue({ $id: id, type: 'string' }, 'hello'), true);
  assert.equal(await validateValue({ $id: id, type: 'number' }, 'hello'), false);
  assert.equal(await validateValue({ $id: id, type: 'number' }, 123), true);
});

test('async schemas, remote refs, unsupported dialects and malformed schemas fail closed', async () => {
  for (const schema of [
    { $async: true }, { $async: false }, { type: 'object', properties: { nested: { $async: true } } },
    { $ref: 'https://untrusted.example/schema' }, { $dynamicRef: 'file:///etc/passwd' },
    { $schema: 'http://json-schema.org/draft-07/schema#' }, { type: 'nonexistent' },
  ]) await assert.rejects(validateSchema(schema), { code: 'invalid_tools' });
  await validateSchema({ $schema: 'https://json-schema.org/draft/2020-12/schema', $defs: { name: { type: 'string' } }, $ref: '#/$defs/name' });
});

test('preflight bounds size, depth and graph complexity before cloning', async () => {
  const cyclic = {}; cyclic.next = cyclic;
  await assert.rejects(validateSchema(cyclic), { code: 'invalid_tools' });
  let nested = { type: 'string' };
  for (let index = 0; index < 40; index++) nested = { properties: { next: nested } };
  await assert.rejects(validateSchema(nested), { code: 'invalid_tools' });
  await assert.rejects(validateSchema({ description: 'x'.repeat(100_001) }), { code: 'invalid_tools' });
  await assert.rejects(validateSchema({ enum: Array.from({ length: 5_001 }, (_, i) => i) }), { code: 'invalid_tools' });
  await assert.rejects(validateValue({}, 'x'.repeat(100_001)), { code: 'invalid_tools' });
  await assert.rejects(validateValue({}, new Array(10_000_000)), { code: 'invalid_tools' });
  await assert.rejects(validateValue({}, { toJSON() { throw new Error('VALUE_CANARY'); } }), error => error.code === 'invalid_tools' && !error.message.includes('VALUE_CANARY'));
  let accessed = false;
  await assert.rejects(validateSchema({ get type() { accessed = true; return 'string'; } }), { code: 'invalid_tools' });
  assert.equal(accessed, false);
});

test('catastrophic patterns are terminated within a bounded wall budget', async () => {
  const start = performance.now();
  await assert.rejects(validateValue({ type: 'string', pattern: '^(a+)+$' }, `${'a'.repeat(100)}!`), error => error.code === 'invalid_tools' && !error.message.includes('aaaa'));
  assert.ok(performance.now() - start < 4_000, 'worker was not terminated promptly');
  assert.equal(await validateValue({ type: 'string', pattern: '^a+$' }, 'aaa'), true);
});

test('bounded admission rejects excess work and recovers after queued workers finish', async () => {
  const jobs = Array.from({ length: 37 }, () => validateValue({ type: 'number' }, 1));
  const results = await Promise.allSettled(jobs);
  assert.equal(results.filter(result => result.status === 'rejected' && result.reason.code === 'schema_busy').length, 1);
  assert.equal(results.filter(result => result.status === 'fulfilled' && result.value === true).length, 36);
  assert.equal(await validateValue({ type: 'number' }, 2), true);
});
