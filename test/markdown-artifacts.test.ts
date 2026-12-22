import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inlineArtifactImages,
  markdownArtifact,
  transcriptFiles,
} from '../web/lib/markdown-artifacts.ts';
import type { Artifact } from '../web/lib/api.ts';

const image: Artifact = {
  id: 'abcdef-1234',
  name: 'diagram.png',
  mime: 'image/png',
  bytes: 10,
  sha256: 'fixture',
  createdAt: 1,
  botId: 'bot',
  taskId: 'task',
  description: '',
};
const files = [image];
test('saved image references resolve only against the message task files', () => {
  for (const url of [
    '/api/artifacts/abcdef-1234/file',
    'diagram.png',
    'outputs/diagram.png',
    '/home/bot/workspace/outputs/diagram.png',
    'sandbox:/mnt/data/diagram.png',
  ]) {
    assert.equal(markdownArtifact(url, files), image, url);
    assert.equal(markdownArtifact(url, []), undefined, url);
  }
  for (const url of [
    '/api/private',
    '/api/artifacts/unknown/file',
    'https://example.com/diagram.png',
    '//example.com/diagram.png',
    'file:///tmp/diagram.png',
    'javascript:diagram.png',
    'data:image/png,diagram.png',
  ]) {
    assert.equal(markdownArtifact(url, files), undefined, url);
  }
  assert.equal(markdownArtifact('diagram.png', [...files, { ...image, id: 'other' }]), undefined);
});
test('only rendered Markdown images suppress their matching image card', () => {
  assert.deepEqual(
    [...inlineArtifactImages('![Diagram](sandbox:/mnt/data/diagram.png)', files)],
    [image.id],
  );
  assert.deepEqual(
    [
      ...inlineArtifactImages(
        '![Diagram][output]\n\n[output]: /api/artifacts/abcdef-1234/file',
        files,
      ),
    ],
    [image.id],
  );
  assert.equal(
    inlineArtifactImages(
      '`![Diagram](diagram.png)`\n\n```md\n![Diagram](diagram.png)\n```\n\n[Download](diagram.png)',
      files,
    ).size,
    0,
  );
  assert.equal(inlineArtifactImages('![Unknown](missing.png)', files).size, 0);
  assert.equal(
    inlineArtifactImages('![SVG](diagram.png)', [{ ...image, mime: 'application/octet-stream' }])
      .size,
    0,
  );
});

test('only image syntax with previewable files suppresses attachment cards', () => {
  assert.deepEqual([...inlineArtifactImages('[diagram](diagram.png)', files)], []);
  assert.deepEqual([...inlineArtifactImages('![image](diagram.png)', [])], []);
  assert.deepEqual(
    [...inlineArtifactImages('![diagram][ref]\n\n[ref]: diagram.png', files)],
    [image.id],
  );
});

test('indexed message files keep unrelated task images private and deduplicate attachments', () => {
  const other = { ...image, id: 'bbbb', taskId: 'other' };
  const upload = { ...image, id: 'cccc', taskId: null };
  const { filesForMessage } = transcriptFiles([other, image, upload]);
  assert.deepEqual(filesForMessage('task', [image.id, 'missing']), [image]);
  assert.deepEqual(filesForMessage(undefined, []), []);
  assert.deepEqual(filesForMessage(undefined, [upload.id, upload.id]), [upload]);
  const ambiguous = filesForMessage('task', [other.id]);
  assert.equal(markdownArtifact(image.name, ambiguous), undefined);
  assert.equal(markdownArtifact('/api/artifacts/bbbb/file', ambiguous), other);
});
