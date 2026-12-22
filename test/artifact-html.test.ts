import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { artifactHtmlDocument, isHtmlArtifact } from '../shared/artifact-html.ts';
import { publicArtifactRoutes } from '../src/http/artifact-shares.ts';
import type { SharedArtifact } from '../src/artifact-sharing/sharing.ts';

test('HTML recognition supports parameters and generic MIME filenames without treating Markdown as HTML', () => {
  for (const mime of [
    'text/html',
    'text/html; charset=utf-8',
    'text/plain',
    'application/octet-stream',
  ])
    assert.equal(isHtmlArtifact({ mime, name: 'dashboard.HTML' }), true);
  for (const mime of ['text/markdown', 'image/svg+xml', 'application/json'])
    assert.equal(isHtmlArtifact({ mime, name: 'dashboard.html' }), false);
  assert.equal(isHtmlArtifact({ mime: 'text/plain', name: 'notes.txt' }), false);
});

test('HTML source follows the restrictive policy and is not truncated or escaped', () => {
  const source =
    '<!doctype html><html><body>' + 'x'.repeat(310000) + '<script>draw()</script></body></html>';
  const doc = artifactHtmlDocument(source);
  assert.ok(doc.endsWith(source));
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('<script>'));
  assert.match(doc, /connect-src 'none'/);
  assert.match(doc, /script-src 'unsafe-inline'/);
  assert.doesNotMatch(doc, /allow-same-origin|unsafe-eval/);
});

test('shared HTML renders in an isolated frame while download bytes and revocation remain intact', async (t) => {
  const content = Buffer.from(
    '<!doctype html><h1>Sales</h1>' +
      ' '.repeat(310000) +
      '<script>document.body.dataset.ready="yes"</script>',
  );
  const artifact: SharedArtifact = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'sales.html',
    mime: 'text/html',
    bytes: content.length,
    sha256: 'a'.repeat(64),
    createdAt: 1,
    botId: null,
    taskId: null,
    description: '',
    content,
  };
  let revoked = false;
  const server = createServer((req, res) => {
    void publicArtifactRoutes(req, res, req.url || '/', async () => {
      if (revoked) throw new Error('Revoked');
      return artifact;
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/share/${'a'.repeat(80)}`;
  const page = await fetch(url);
  const markup = await page.text();
  assert.match(markup, /<iframe sandbox="allow-scripts"/);
  assert.doesNotMatch(markup, /allow-same-origin|<script>|Preview shortened/);
  assert.match(page.headers.get('content-security-policy') || '', /frame-src 'self'/);
  const preview = await fetch(url + '/preview');
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'text/html; charset=utf-8');
  const policy = preview.headers.get('content-security-policy') || '';
  assert.match(policy, /sandbox allow-scripts/);
  assert.match(policy, /connect-src 'none'/);
  assert.match(policy, /frame-ancestors 'self'/);
  assert.doesNotMatch(policy, /allow-same-origin/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), content);
  const download = await fetch(url + '/file');
  assert.match(download.headers.get('content-disposition') || '', /^attachment/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), content);
  revoked = true;
  assert.equal((await fetch(url + '/preview')).status, 404);
});
