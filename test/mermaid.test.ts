import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { isDiagramRequest, isDiagramResponse, isMermaidLanguage } from '../web/mermaid/protocol.ts';

test('Mermaid fence detection is case insensitive and leaves ordinary code alone', () => {
  for (const language of ['mermaid', 'Mermaid', ' MERMAID ', 'mermaid title'])
    assert.equal(isMermaidLanguage(language), true);
  for (const language of ['', 'js', 'mermaid-js', 'notmermaid'])
    assert.equal(isMermaidLanguage(language), false);
});
test('renderer messages require typed identities and bounded display sizes', () => {
  const request = { type: 'render-mermaid', id: 'a', source: 'graph TD; A-->B', dark: false };
  assert.equal(isDiagramRequest(request), true);
  for (const value of [
    null,
    {},
    { ...request, source: {} },
    { ...request, dark: 'false' },
    { ...request, id: 'a'.repeat(101) },
  ])
    assert.equal(isDiagramRequest(value), false);
  const response = { type: 'mermaid-result', id: 'a', height: 200, failed: false };
  assert.equal(isDiagramResponse(response), true);
  for (const height of [NaN, Infinity, -1, 39, 1201, '100'])
    assert.equal(isDiagramResponse({ ...response, height }), false);
  assert.equal(isDiagramResponse({ ...response, failed: 'false' }), false);
});
test('web ships the offline renderer and restrictive document', async () => {
  for (const name of ['index.html', 'renderer.js', 'LICENSE.mermaid', 'THIRD_PARTY_NOTICES']) {
    const web = await readFile(new URL(`../public/mermaid/${name}`, import.meta.url));
    assert.ok(web.length > 0, name);
    if (name === 'index.html') {
      assert.match(web.toString(), /connect-src 'none'/);
      assert.match(web.toString(), /default-src 'none'/);
      assert.doesNotMatch(web.toString(), /https?:\/\//);
    }
  }
});
