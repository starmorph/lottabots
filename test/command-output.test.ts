import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  commandOutputPage,
  commandResultPreview,
  parseCommandOutputRequest,
  parseOutputCapture,
  type OutputCapture,
} from '../shared/contracts/command-output.ts';
import { encodeResult, parseResultPayload } from '../shared/contracts/result-outbox.ts';

const reference = { taskId: randomUUID(), resultId: randomUUID(), digest: 'a'.repeat(64) };
const capture = (stdout: string, stderr = ''): OutputCapture => ({
  complete: true,
  stdoutBytes: Buffer.byteLength(stdout),
  stderrBytes: Buffer.byteLength(stderr),
  capturedStdoutBytes: Buffer.byteLength(stdout),
  capturedStderrBytes: Buffer.byteLength(stderr),
  limitBytes: 1_000_000,
});

void test('Unicode code-point pages reconstruct full captured output beyond the maximum page size', () => {
  const stdout = 'A🙂é漢𝄞\n'.repeat(5_000);
  let offset = 0;
  const pages: string[] = [];
  for (;;) {
    const request = parseCommandOutputRequest({ ...reference, stream: 'stdout', offset });
    const page = commandOutputPage(stdout, request, capture(stdout));
    assert.equal(page.offset, offset);
    assert.equal(page.offsetUnit, 'unicode_code_points');
    assert.equal(page.totalChars, 30_000);
    assert.equal(page.captureComplete, true);
    assert.ok(Array.from(page.text).length <= 12_000);
    for (const character of page.text) {
      const point = character.codePointAt(0);
      assert.ok(point !== undefined && (point < 0xd800 || point > 0xdfff));
    }
    pages.push(page.text);
    if (page.nextOffset === null) break;
    assert.equal(page.nextOffset, offset + Array.from(page.text).length);
    offset = page.nextOffset;
  }
  assert.deepEqual(
    pages.map((page) => Array.from(page).length),
    [12_000, 12_000, 6_000],
  );
  assert.equal(pages.join(''), stdout);
  const emoji = commandOutputPage('🙂éZ', { stream: 'stdout', offset: 0, limit: 1 });
  assert.equal(emoji.text, '🙂');
  assert.equal(emoji.nextOffset, 1);
  assert.equal(commandOutputPage('🙂éZ', { stream: 'stdout', offset: 1, limit: 1 }).text, 'é');
});

void test('EOF, invalid ranges and legacy completeness remain explicit', () => {
  const legacy = commandOutputPage('legacy', { stream: 'stderr', offset: 6, limit: 1 });
  assert.equal(legacy.text, '');
  assert.equal(legacy.totalChars, 6);
  assert.equal(legacy.nextOffset, null);
  assert.equal(legacy.captureComplete, null);
  assert.equal('outputCapture' in legacy, false);
  assert.throws(
    () => commandOutputPage('legacy', { stream: 'stdout', offset: 7, limit: 1 }),
    /captured length/,
  );
  assert.deepEqual(parseCommandOutputRequest({ ...reference, stream: 'stderr' }), {
    taskId: reference.taskId,
    resultId: reference.resultId,
    stream: 'stderr',
    offset: 0,
    limit: 12_000,
  });
  for (const invalid of [
    null,
    [],
    { ...reference, stream: 'both' },
    ...[-1, 1.5, Infinity, '1', null].map((offset) => ({ ...reference, stream: 'stdout', offset })),
    ...[0, 12_001, -1, 1.5, '1', null].map((limit) => ({ ...reference, stream: 'stdout', limit })),
  ])
    assert.throws(() => parseCommandOutputRequest(invalid), /Invalid command output/);
});

void test('model previews retain full durable references and distinguish preview clipping from incomplete capture', () => {
  const stdout = '🙂'.repeat(15_001),
    stderr = 'diagnostic\n'.repeat(501);
  const payload = {
    stdout,
    stderr,
    error: 'Command exited 1',
    exitCode: 1,
    outputCapture: capture(stdout, stderr),
    files: [{ path: 'private.txt', base64: 'cHJpdmF0ZQ==' }],
    outputs: [{ name: 'private.txt', mime: 'text/plain', base64: 'cHJpdmF0ZQ==' }],
  };
  const preview = commandResultPreview(payload, reference);
  assert.equal(Array.from(preview.stdout).length, 2_000);
  assert.equal(Array.from(preview.stderr).length, 2_000);
  assert.equal(preview.stdoutChars, 15_001);
  assert.equal(preview.stderrChars, 5_511);
  assert.equal(preview.stdoutPreviewTruncated, true);
  assert.equal(preview.stderrPreviewTruncated, true);
  assert.equal(preview.captureComplete, true);
  assert.deepEqual(preview.outputReference, reference);
  assert.equal(preview.error, payload.error);
  assert.equal(preview.exitCode, 1);
  assert.equal('files' in preview, false);
  assert.equal('outputs' in preview, false);
  const encoded: unknown = JSON.parse(encodeResult(payload));
  const saved = parseResultPayload(encoded);
  assert.equal(saved.stdout, stdout);
  assert.equal(saved.stderr, stderr);
  const incomplete: OutputCapture = {
    ...capture('prefix'),
    complete: false,
    reason: 'output_limit',
    stdoutBytes: 2_000_000,
  };
  const page = commandOutputPage(
    'prefix',
    { stream: 'stdout', offset: 0, limit: 12_000 },
    incomplete,
  );
  assert.equal(page.nextOffset, null);
  assert.equal(page.captureComplete, false);
  assert.equal(page.totalChars, 6);
  assert.deepEqual(page.outputCapture, incomplete);
  assert.equal(commandResultPreview({ stdout: 'legacy' }, reference).captureComplete, null);
});

void test('capture validation rejects inconsistent counts and reasons without rejecting valid nonzero exit or UTF-8 replacement', () => {
  const complete = capture('done');
  assert.deepEqual(
    parseResultPayload({ stdout: 'done', exitCode: 1, outputCapture: complete }).outputCapture,
    complete,
  );
  for (const invalid of [
    { ...complete, complete: false },
    { ...complete, reason: 'timeout' },
    { ...complete, stdoutBytes: 3 },
    { ...complete, capturedStdoutBytes: -1 },
    { ...complete, limitBytes: 3 },
    { ...complete, limitBytes: 0 },
    { ...complete, stdoutBytes: 0.1 },
    { ...complete, stderrBytes: Infinity },
    { ...complete, complete: false, reason: 'unknown' },
  ])
    assert.throws(() => parseOutputCapture(invalid), /capture/);
  const invalidUtf8 = Buffer.from([0xff, 0x61]);
  const decoded = invalidUtf8.toString('utf8');
  const replacement: OutputCapture = {
    ...capture(decoded),
    stdoutBytes: 2,
    capturedStdoutBytes: 2,
  };
  assert.equal(parseResultPayload({ stdout: decoded, outputCapture: replacement }).stdout, decoded);
  assert.equal(parseResultPayload({ stdout: 'legacy unchecked count' }).outputCapture, undefined);
});
