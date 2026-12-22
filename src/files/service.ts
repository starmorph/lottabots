import type { Store } from '../store.ts';
import { text } from '../store.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import { record, isInteger } from '../../shared/contracts/validation.ts';
import {
  fileMetadata,
  fileChecksum,
  assertFileLocation,
  readFileContent,
  storeFileContent,
  type StoredFileRow,
} from '../storage/working-file-objects.ts';
export type { FileMetadata } from '../storage/working-file-objects.ts';
import { randomUUID } from 'node:crypto';
import { detectedMime } from '../media.ts';

export const FILE_LIMITS = { count: 100, bytes: 4_000_000, total: 12_000_000 };
export function filePath(path: unknown) {
  if (
    typeof path !== 'string' ||
    path.length > 240 ||
    !path
      .split('/')
      .every(
        (p) => /^[a-zA-Z0-9_-][a-zA-Z0-9_. -]*$/.test(p) && !p.endsWith(' ') && !p.endsWith('.'),
      )
  )
    throw new Error(
      'Use a relative file path without hidden files, traversal, or special characters',
    );
  return path;
}
export function validateFiles(items: unknown) {
  if (!Array.isArray(items) || items.length > FILE_LIMITS.count)
    throw new Error('Sandbox file count limit exceeded');
  const names = new Set<string>();
  let total = 0;
  return items.map((value: unknown) => {
    const item = record(value);
    const path = filePath(item.path);
    if (
      names.has(path) ||
      [...names].some((name) => name.startsWith(path + '/') || path.startsWith(name + '/'))
    )
      throw new Error('Conflicting sandbox paths');
    names.add(path);
    if (
      typeof item.base64 !== 'string' ||
      item.base64.length > Math.ceil(FILE_LIMITS.bytes / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.base64)
    )
      throw new Error('Invalid sandbox file bytes');
    const content = Buffer.from(item.base64, 'base64');
    total += content.length;
    if (content.length > FILE_LIMITS.bytes || total > FILE_LIMITS.total)
      throw new Error('Sandbox file size limit exceeded');
    return { path, content, mime: detectedMime(content, 'application/octet-stream', path) };
  });
}
const isText = (mime: string) => mime.startsWith('text/') || mime === 'application/json';
export class FileService {
  declare store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  private async storedRows(botId: string) {
    await this.store.bot(botId);
    return this.store.query<StoredFileRow>(
      'SELECT path,json,content FROM bot_files WHERE bot_id=$1 ORDER BY path',
      [botId],
    );
  }
  async rows(botId: string) {
    const rows = [];
    for (const row of await this.storedRows(botId))
      rows.push({
        path: row.path,
        json: fileMetadata(row.json),
        content: await readFileContent(this.store, botId, row),
      });
    return rows;
  }
  async list(botId: string) {
    await this.store.bot(botId);
    const rows = await this.store.query<Pick<StoredFileRow, 'json'>>(
      'SELECT json FROM bot_files WHERE bot_id=$1 ORDER BY path',
      [botId],
    );
    return { files: rows.map((row) => fileMetadata(row.json)), limits: FILE_LIMITS };
  }
  async get(botId: string, path: string) {
    filePath(path);
    await this.store.bot(botId);
    const [row] = await this.store.query<StoredFileRow>(
      'SELECT path,json,content FROM bot_files WHERE bot_id=$1 AND path=$2',
      [botId, path],
    );
    if (!row) throw new Error('Sandbox file not found');
    return {
      path: row.path,
      json: fileMetadata(row.json),
      content: await readFileContent(this.store, botId, row),
    };
  }
  async snapshot(botId: string) {
    return (await this.rows(botId)).map((row) => ({
      path: row.path,
      base64: row.content.toString('base64'),
    }));
  }
  replace(botId: string, items: unknown) {
    return this.store.transaction(() => this.replaceInTransaction(botId, items));
  }
  private async replaceInTransaction(botId: string, items: unknown) {
    const files = validateFiles(items),
      old = await this.storedRows(botId),
      byPath = new Map(old.map((row) => [row.path, row]));
    const prepared = [];
    for (const file of files) {
      const prior = byPath.get(file.path);
      if (prior?.json.objectStorage != null) assertFileLocation(this.store, botId, prior.json);
      const unchanged =
        prior &&
        (prior.json.sha256 === undefined
          ? prior.content.equals(file.content)
          : prior.json.bytes === file.content.length &&
            prior.json.sha256 === fileChecksum(file.content));
      if (unchanged) {
        prepared.push(prior);
        continue;
      }
      const saved = await storeFileContent(
        this.store,
        botId,
        {
          path: file.path,
          mime: file.mime,
          bytes: file.content.length,
          version: randomUUID(),
          updatedAt: Date.now(),
        },
        file.content,
      );
      prepared.push({ path: file.path, ...saved });
    }
    // Upload and verify the entire checkpoint before replacing its committed manifest.
    // The caller's result receipt and authorization checks share this transaction.
    await this.store.query('DELETE FROM bot_files WHERE bot_id=$1', [botId]);
    for (const row of prepared)
      await this.store.query(
        'INSERT INTO bot_files(bot_id,path,json,content) VALUES ($1,$2,$3,$4)',
        [botId, row.path, row.json, row.content],
      );
    return this.list(botId);
  }
  write(botId: string, path: unknown, content: Buffer, expectedVersion: unknown) {
    return this.store.transaction(() =>
      this.writeInTransaction(botId, path, content, expectedVersion),
    );
  }
  private async writeInTransaction(
    botId: string,
    value: unknown,
    content: Buffer,
    expectedVersion: unknown,
  ) {
    const path = filePath(value);
    filePath(path);
    const rows = await this.rows(botId),
      prior = rows.find((row: { path: string }) => row.path === path);
    if ((prior?.json.version ?? null) !== expectedVersion)
      throw new Error(
        'File changed. Read its current version before editing; use null only for a new file.',
      );
    await this.replace(botId, [
      ...rows
        .filter((row: { path: string }) => row.path !== path)
        .map((row) => ({ path: row.path, base64: row.content.toString('base64') })),
      { path, base64: content.toString('base64') },
    ]);
    return (await this.get(botId, path)).json;
  }
  tool(task: TaskRecord, name: string, args: unknown = {}) {
    return this.store.transaction(() => this.toolInTransaction(task, name, args));
  }
  private async toolInTransaction(task: TaskRecord, name: string, input: unknown = {}) {
    const args = record(input);
    const botId = task.botId;
    if (name === 'list_files') return this.list(botId);
    if (name === 'search_files') {
      if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 200)
        throw new Error('Provide a search query of 1–200 characters');
      const needle = args.query.toLowerCase(),
        matches = [];
      for (const row of await this.storedRows(botId)) {
        if (row.path.toLowerCase().includes(needle))
          matches.push({ path: row.path, version: row.json.version, kind: 'filename' });
        if (isText(row.json.mime)) {
          const content = await readFileContent(this.store, botId, row);
          const lines = content.toString('utf8').split('\n');
          for (let i = 0; i < lines.length && matches.length < 40; i++)
            if (lines[i].toLowerCase().includes(needle))
              matches.push({
                path: row.path,
                version: row.json.version,
                line: i + 1,
                text: lines[i].slice(0, 500),
              });
        }
        if (matches.length >= 40) break;
      }
      return { matches: matches.slice(0, 40), limit: 40 };
    }
    if (name === 'write_file') {
      if (
        typeof args.content !== 'string' ||
        args.content.length > 300_000 ||
        args.content.includes('\0')
      )
        throw new Error('Write text files up to 300,000 characters');
      return this.write(botId, args.path, Buffer.from(args.content), args.expectedVersion);
    }
    if (name === 'import_file') {
      const artifact = await this.store.artifact(text(args.artifactId, 'Artifact ID', 120), true);
      return this.write(botId, args.path, artifact.content!, args.expectedVersion);
    }
    const row = await this.get(botId, filePath(args.path));
    if (name === 'read_file') {
      const start = args.startLine ?? 1,
        limit = args.lineCount ?? 200;
      if (!isInteger(start) || start < 1 || !isInteger(limit) || limit < 1 || limit > 1000)
        throw new Error('Invalid line range');
      if (!isText(row.json.mime))
        return {
          ...row.json,
          message:
            'Use read_document for Office files, or publish_file then read_artifact for images/PDFs.',
        };
      const lines = row.content.toString('utf8').split('\n'),
        content = lines.slice(start - 1, start - 1 + limit).join('\n');
      return {
        ...row.json,
        startLine: start,
        totalLines: lines.length,
        content: content.slice(0, 60000),
        truncated: content.length > 60000 || start - 1 + limit < lines.length,
      };
    }
    if (name === 'publish_file')
      return this.store.saveArtifact({
        name: typeof args.name === 'string' && args.name ? args.name : row.path.split('/').at(-1)!,
        content: row.content,
        mime: row.json.mime,
        botId,
        taskId: task.id,
        replacesArtifactId:
          args.replacesArtifactId === undefined
            ? undefined
            : text(args.replacesArtifactId, 'Previous artifact ID', 120),
      });
    if (args.expectedVersion !== row.json.version)
      throw new Error('File changed. Read its current version before editing.');
    if (name === 'patch_file') {
      if (
        !isText(row.json.mime) ||
        typeof args.oldText !== 'string' ||
        !args.oldText ||
        typeof args.newText !== 'string' ||
        args.newText.includes('\0') ||
        args.oldText.length > 60000 ||
        args.newText.length > 300000
      )
        throw new Error('Patch requires bounded text and an exact nonempty match');
      const content = row.content.toString('utf8'),
        index = content.indexOf(args.oldText);
      if (index < 0 || content.indexOf(args.oldText, index + args.oldText.length) >= 0)
        throw new Error('Patch text must match exactly once');
      return this.write(
        botId,
        args.path,
        Buffer.from(
          content.slice(0, index) + args.newText + content.slice(index + args.oldText.length),
        ),
        args.expectedVersion,
      );
    }
    if (name === 'move_file') {
      const to = filePath(args.to);
      if ((await this.rows(botId)).some((file: { path: string }) => file.path === to))
        throw new Error('Destination already exists');
      await this.store.query('DELETE FROM bot_files WHERE bot_id=$1 AND path=$2', [
        botId,
        row.path,
      ]);
      return this.write(botId, to, row.content, null);
    }
    if (name === 'delete_file') {
      await this.store.query('DELETE FROM bot_files WHERE bot_id=$1 AND path=$2', [
        botId,
        row.path,
      ]);
      return { path: row.path, deleted: true };
    }
    throw new Error('Unknown file tool');
  }
}
