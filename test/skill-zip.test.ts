import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import { readSkillZip } from '../shared/contracts/skill-zip.ts';
import { prepareSkillUpload } from '../shared/contracts/skill-upload.ts';

type Entry = {
  path: string;
  data?: string | Uint8Array;
  store?: boolean;
  flags?: number;
  mode?: number;
  size?: number;
  crc?: number;
};

/** Minimal zip writer for tests: stored or deflated entries, optional field overrides. */
function zip(entries: Entry[]) {
  const locals: Buffer[] = [],
    central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path);
    const raw = Buffer.from(entry.data ?? '');
    const body = entry.store ? raw : deflateRawSync(raw);
    const method = entry.store ? 0 : 8;
    const crc = entry.crc ?? crc32(raw);
    const size = entry.size ?? raw.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.flags ?? 0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(0x031e, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(entry.flags ?? 0, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(body.length, 20);
    record.writeUInt32LE(size, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
    record.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    central.push(record, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

const skillMd = '---\nname: aeo-review\ndescription: Review AEO articles\n---\nBody';

test('unpacks a Mac-made skill zip into the same payload as a folder', async () => {
  const archive = zip([
    { path: 'aeo-review/', store: true },
    { path: 'aeo-review/SKILL.md', data: skillMd },
    { path: 'aeo-review/references/sources.md', data: 'render.com/docs', store: true },
    { path: 'aeo-review/.DS_Store', data: 'x' },
    { path: '__MACOSX/aeo-review/._SKILL.md', data: 'resource fork' },
  ]);
  const files = await readSkillZip(archive);
  assert.deepEqual(
    files.map(({ path }) => path),
    ['aeo-review/SKILL.md', 'aeo-review/references/sources.md'],
  );
  const upload = prepareSkillUpload(files);
  assert.equal(upload.name, 'aeo-review');
  assert.deepEqual(Object.keys(upload.files).sort(), ['SKILL.md', 'references/sources.md']);
  assert.equal(Buffer.from(upload.files['SKILL.md'], 'base64').toString(), skillMd);
});

test('a flat .skill archive with SKILL.md at the root works too', async () => {
  const upload = prepareSkillUpload(await readSkillZip(zip([{ path: 'SKILL.md', data: skillMd }])));
  assert.deepEqual(Object.keys(upload.files), ['SKILL.md']);
});

test('rejects unsafe, oversized, encrypted, linked and damaged archives', async () => {
  const cases: [Uint8Array, RegExp][] = [
    [new TextEncoder().encode('not a zip at all, just text'), /not a readable \.zip/],
    [zip([{ path: '../escape.md', data: 'x' }]), /Unsupported file path/],
    [zip([{ path: '/etc/passwd', data: 'x' }]), /Unsupported file path/],
    // Declared sizes are checked before inflating, so a zip bomb never expands.
    [
      zip([
        { path: 'SKILL.md', data: skillMd },
        { path: 'big.bin', data: 'x', size: 2_000_001 },
      ]),
      /larger than 2 MB/,
    ],
    [
      zip(
        Array.from({ length: 3 }, (_, i) => ({
          path: `part-${i}.bin`,
          data: 'x',
          size: 1_900_000,
        })),
      ),
      /larger than 5 MB/,
    ],
    // An entry that inflates past its declared size stops at the declared size.
    [zip([{ path: 'SKILL.md', data: 'x'.repeat(5000), size: 10 }]), /larger than the archive says/],
    [zip([{ path: 'SKILL.md', data: skillMd, flags: 1 }]), /Password-protected/],
    [zip([{ path: 'SKILL.md', data: 'target', mode: 0o120777 }]), /symbolic link/],
    [zip([{ path: 'SKILL.md', data: skillMd, crc: 1 }]), /integrity check/],
  ];
  for (const [archive, pattern] of cases) await assert.rejects(readSkillZip(archive), pattern);
});
