import {
  SKILL_UPLOAD_BYTES,
  SKILL_UPLOAD_FILE_BYTES,
  SKILL_UPLOAD_FILES,
  isIgnoredSkillPath,
  skillPathSegments,
  type PickedSkillFile,
} from './skill-upload.ts';

/** Largest archive accepted: compressed data never exceeds what it unpacks to by much. */
export const SKILL_ZIP_BYTES = SKILL_UPLOAD_BYTES + 1_000_000;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Inflates raw deflate data, stopping as soon as it would exceed the declared size. */
async function inflate(data: Uint8Array, expected: number, path: string) {
  const reader = new Blob([data.slice()])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader();
  const output = new Uint8Array(expected);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > expected)
        throw new Error(`${path} is larger than the archive says.`);
      output.set(value, length);
      length += value.length;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof Error && error.message.includes('larger than the archive')) throw error;
    throw new Error(`${path} could not be unpacked. The archive may be damaged.`);
  }
  if (length !== expected)
    throw new Error(`${path} could not be unpacked. The archive may be damaged.`);
  return output;
}

/** Reads the files of a skill .zip or .skill archive. Sizes come from the central
 * directory and are checked against the upload limits before anything is inflated. */
export async function readSkillZip(archive: Uint8Array): Promise<PickedSkillFile[]> {
  if (archive.length > SKILL_ZIP_BYTES) throw new Error('The archive is larger than 6 MB.');
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const fail = (): never => {
    throw new Error('This file is not a readable .zip archive.');
  };
  let end = -1;
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 65_557); offset--)
    if (view.getUint32(offset, true) === 0x06054b50) {
      end = offset;
      break;
    }
  if (end < 0) fail();
  const count = view.getUint16(end + 10, true),
    directoryOffset = view.getUint32(end + 16, true);
  if (count === 0xffff || directoryOffset === 0xffffffff)
    throw new Error('ZIP64 archives are not supported. Re-create the zip with a standard tool.');
  const entries: {
    path: string;
    method: number;
    crc: number;
    compressed: number;
    size: number;
    local: number;
  }[] = [];
  let offset = directoryOffset,
    total = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > archive.length || view.getUint32(offset, true) !== 0x02014b50) fail();
    const flags = view.getUint16(offset + 8, true),
      method = view.getUint16(offset + 10, true),
      crc = view.getUint32(offset + 16, true),
      compressed = view.getUint32(offset + 20, true),
      size = view.getUint32(offset + 24, true),
      nameLength = view.getUint16(offset + 28, true),
      extraLength = view.getUint16(offset + 30, true),
      commentLength = view.getUint16(offset + 32, true),
      mode = view.getUint32(offset + 38, true) >>> 16,
      local = view.getUint32(offset + 42, true);
    const path = new TextDecoder().decode(archive.subarray(offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;
    const segments = skillPathSegments(path);
    if (path.endsWith('/') || isIgnoredSkillPath(segments)) continue;
    if (flags & 1) throw new Error('Password-protected archives are not supported.');
    if ((mode & 0o170000) === 0o120000)
      throw new Error(`${path} is a symbolic link, which skills cannot contain.`);
    if (method !== 0 && method !== 8)
      throw new Error(`${path} uses an unsupported compression method.`);
    if (size > SKILL_UPLOAD_FILE_BYTES) throw new Error(`${path} is larger than 2 MB.`);
    total += size;
    if (total > SKILL_UPLOAD_BYTES) throw new Error('The skill is larger than 5 MB.');
    entries.push({ path, method, crc, compressed, size, local });
    if (entries.length > SKILL_UPLOAD_FILES)
      throw new Error('A skill can contain at most 1,000 files.');
  }
  const files: PickedSkillFile[] = [];
  for (const entry of entries) {
    const { local, path } = entry;
    if (local + 30 > archive.length || view.getUint32(local, true) !== 0x04034b50) fail();
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + entry.compressed > archive.length) fail();
    const data = archive.subarray(start, start + entry.compressed);
    const bytes =
      entry.method === 0
        ? entry.compressed === entry.size
          ? data.slice()
          : fail()
        : await inflate(data, entry.size, path);
    if (crc32(bytes) !== entry.crc)
      throw new Error(`${path} failed its integrity check. The archive may be damaged.`);
    files.push({ path, bytes });
  }
  return files;
}
