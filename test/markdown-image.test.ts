import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownImageURL } from '../web/lib/markdown-image.ts';

test('Markdown images preserve HTTPS photo URLs and transformations', () => {
  const source = 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?w=1080&q=80';
  assert.equal(markdownImageURL(source), source);
});

test('Markdown images cannot load application-relative, insecure, embedded, or credential-bearing sources', () => {
  for (const source of [
    undefined,
    '',
    '/api/private',
    '//example.com/a.png',
    'http://example.com/a.png',
    'file:///tmp/private',
    'data:image/png;base64,AA==',
    'javascript:alert(1)',
    'https://user:secret@example.com/a.png',
    'https://example.com\n',
    'https://',
    'https://example.com/a b.png',
  ]) {
    assert.equal(markdownImageURL(source), null, source);
  }
});
