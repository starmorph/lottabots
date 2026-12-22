import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isRecord } from '../../shared/contracts/validation.ts';
import { sandboxClient } from '../render.ts';
import type { Store } from '../store.ts';
import type { Session } from '../session.ts';
import { PROJECT_DRIVE_MOUNT } from './sandbox.ts';
import type {
  DrivePage,
  DrivePreview,
  DriveChange,
  DriveAttachment,
} from '../../shared/contracts/project-drive.ts';

export async function driveForBot(store: Store, botId: string) {
  const bot = await store.bot(botId);
  if (bot.multiplayerExecution) return undefined;
  const [drive] = await store.query<{ id: string; label: string }>(
    'SELECT d.id,d.label FROM project_drives d JOIN project_drive_bots b ON b.drive_id=d.id WHERE b.bot_id=$1',
    [botId],
  );
  return drive;
}

export function mountedSandbox(botId: string, driveId: string, session?: Session | null) {
  return session?.botId === botId &&
    session.projectDriveId === driveId &&
    session.workspaceReady &&
    !session.stopped &&
    session.expiresAt > Date.now()
    ? session.sandboxId
    : undefined;
}

export function driveRequest(
  mode: 'list' | 'find' | 'read' | 'snapshot' | 'attachment' | 'upload' | 'create' | 'edit',
  input: Record<string, unknown>,
) {
  const path = input.path ?? '',
    query = input.query ?? '',
    offset = input.offset ?? 0;
  if (
    typeof path !== 'string' ||
    path.length > 4096 ||
    path.includes('\0') ||
    (path && path.split('/').some((part) => !part || part === '.' || part === '..')) ||
    (!['list', 'find'].includes(mode) && !path)
  )
    throw new Error('Use a relative path on the drive');
  if (typeof query !== 'string' || query.length > 200) throw new Error('Invalid drive search');
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error('Invalid drive offset');
  const base = { path, query, offset };
  if (mode === 'upload') return { ...base, mode, base64: driveBase64(input.base64) };
  if (mode === 'create' || mode === 'edit') {
    const field = (key: string) => {
      const value = input[key];
      if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > 24_000)
        throw new Error('Provide UTF-8 text up to 24 KB per field');
      return value;
    };
    if (path.split('/').some((part) => part.startsWith('.render-bots-')))
      throw new Error('Reserved drive path');
    if (mode === 'create') return { ...base, mode, content: field('content') };
    const oldText = field('oldText');
    if (!oldText) throw new Error('Select one nonempty passage to edit');
    return { ...base, mode, oldText, newText: field('newText') };
  }
  return { ...base, mode };
}

export function driveBase64(value: unknown): string {
  if (typeof value !== 'string' || value.length > 5333336 || !value.length)
    throw new Error('Choose a nonempty file up to 4 MB');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > 4000000 || bytes.toString('base64') !== value)
    throw new Error('Invalid drive file encoding or size');
  return value;
}

export async function inspectDrive(
  sandboxId: string,
  request: ReturnType<typeof driveRequest>,
): Promise<DrivePage | DrivePreview | DriveAttachment | DriveChange | { error: string }> {
  const script = await readFile(
    new URL('../../workspace/drive_reader.py', import.meta.url),
    'utf8',
  );
  // The sandbox exec argument is limited by Linux MAX_ARG_STRLEN. Stage larger
  // uploads under a root-owned directory and feed them to the unprivileged helper.
  const payload = JSON.stringify(request);
  const staged =
    request.mode === 'upload' && payload.length > 48000
      ? '/run/render-bots-upload-' + randomUUID()
      : null;
  if (staged)
    await sandboxClient().upload(sandboxId, staged, Buffer.from(payload), undefined, {
      signal: AbortSignal.timeout(20000),
    });
  const argument = staged ? '-' : Buffer.from(payload).toString('base64');
  // The program and mount are fixed. The encoded arguments contain only data.
  const quotedScript = "'" + script.replaceAll("'", "'\\''") + "'";
  const invoke = `/usr/sbin/runuser -u bot -- /usr/bin/python3 -I -c ${quotedScript} ${PROJECT_DRIVE_MOUNT} '${argument}'`;
  const command = staged ? `trap 'rm -f -- ${staged}' EXIT; ${invoke} < ${staged}` : invoke;
  const stream = await sandboxClient().exec(
    sandboxId,
    command,
    undefined,
    AbortSignal.timeout(15000),
  );
  let output = '',
    exit: number | undefined;
  for await (const event of stream) {
    if (event.type === 'exit') exit = event.exit_code;
    else if (event.stream === 'stdout') {
      output += event.data;
      if (output.length > 5_500_000) throw new Error('Drive response exceeds limit');
    }
  }
  if (exit !== 0) throw new Error('The mounted drive could not be read');
  const result: unknown = JSON.parse(output);
  // Controlled reader errors are sent as data, outside Workflow run history.
  if (isRecord(result) && typeof result.error === 'string') return { error: result.error };
  return driveResult(request, result);
}

export function driveResult(
  request: ReturnType<typeof driveRequest>,
  result: unknown,
): DrivePage | DrivePreview | DriveAttachment | DriveChange {
  if (isRecord(result)) {
    if (typeof result.error === 'string') throw new Error(result.error);
    if (request.mode === 'attachment') return { base64: driveBase64(result.base64) };
    if (request.mode === 'create' || request.mode === 'edit' || request.mode === 'upload') {
      if (
        result.path !== request.path ||
        typeof result.bytes !== 'number' ||
        !Number.isSafeInteger(result.bytes) ||
        result.bytes < 0 ||
        typeof result.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(result.sha256)
      )
        throw new Error('Unconfirmed drive change');
      return { path: request.path, bytes: result.bytes, sha256: result.sha256 };
    }
    const next = result.nextOffset;
    if (
      next === null ||
      (typeof next === 'number' && Number.isSafeInteger(next) && next > request.offset)
    ) {
      if (request.mode === 'snapshot') {
        if (
          next !== null ||
          typeof result.content !== 'string' ||
          Buffer.byteLength(result.content) > 300000
        )
          throw new Error('Incomplete drive artifact');
        return { content: result.content, nextOffset: null };
      }
      if (request.mode === 'read' && typeof result.content === 'string')
        return { content: result.content, nextOffset: next };
      if (
        request.mode !== 'read' &&
        Array.isArray(result.entries) &&
        typeof result.incomplete === 'boolean'
      ) {
        return {
          entries: result.entries.map((entry: unknown) => {
            if (
              !isRecord(entry) ||
              typeof entry.path !== 'string' ||
              typeof entry.directory !== 'boolean'
            )
              throw new Error('Invalid drive entry');
            return { path: entry.path, directory: entry.directory };
          }),
          incomplete: result.incomplete,
          nextOffset: next,
        };
      }
    }
  }
  throw new Error('Invalid drive response');
}
