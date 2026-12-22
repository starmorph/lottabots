import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareSkillUpload, readSkillMetadata } from '../shared/contracts/skill-upload.ts';

const bytes = (text: string) => new TextEncoder().encode(text);
const md = (name = 'aeo-review', description = 'Review AEO articles') =>
  `---\nname: ${name}\ndescription: ${description}\n---\nBody`;
const decode = (value: string) => Buffer.from(value, 'base64').toString('utf8');

test('a single Markdown file becomes SKILL.md whatever its name', () => {
  const upload = prepareSkillUpload([{ path: 'aeo-final-review.md', bytes: bytes(md()) }]);
  assert.equal(upload.name, 'aeo-review');
  assert.equal(upload.description, 'Review AEO articles');
  assert.deepEqual(Object.keys(upload.files), ['SKILL.md']);
  assert.equal(decode(upload.files['SKILL.md']), md());
});

test('a folder keeps reference files, drops its top directory and skips hidden files', () => {
  const upload = prepareSkillUpload([
    { path: 'aeo-review/SKILL.md', bytes: bytes(md()) },
    { path: 'aeo-review/references/sources.md', bytes: bytes('docs') },
    { path: 'aeo-review/.DS_Store', bytes: bytes('x') },
    { path: 'aeo-review/.git/config', bytes: bytes('x') },
    { path: 'aeo-review/node_modules/pkg/index.js', bytes: bytes('x') },
  ]);
  assert.deepEqual(Object.keys(upload.files).sort(), ['SKILL.md', 'references/sources.md']);
  assert.equal(upload.bytes, md().length + 4);
});

test('folded YAML descriptions and quoted values are read', () => {
  assert.deepEqual(
    readSkillMetadata('---\nname: "aeo-review"\ndescription: >\n  Review AEO\n  articles\n---\n'),
    { name: 'aeo-review', description: 'Review AEO articles' },
  );
});

test('explains what is wrong with an unusable upload', () => {
  const cases: [Parameters<typeof prepareSkillUpload>[0], RegExp][] = [
    [[], /Choose/],
    [
      [
        { path: 'skill/README.md', bytes: bytes(md()) },
        { path: 'skill/x.md', bytes: bytes('x') },
      ],
      /SKILL\.md at its top level/,
    ],
    [[{ path: 'notes.txt', bytes: bytes(md()) }], /SKILL\.md at its top level/],
    [[{ path: 'SKILL.md', bytes: bytes('no frontmatter') }], /frontmatter/],
    [[{ path: 'SKILL.md', bytes: bytes('---\nname: x\n---\n') }], /name and a description/],
    [[{ path: 'SKILL.md', bytes: bytes(md('bad name')) }], /letters, numbers/],
    [
      [
        { path: 'SKILL.md', bytes: bytes(md()) },
        { path: 'big.bin', bytes: new Uint8Array(2_000_001) },
      ],
      /larger than 2 MB/,
    ],
  ];
  for (const [picked, pattern] of cases) assert.throws(() => prepareSkillUpload(picked), pattern);
});
