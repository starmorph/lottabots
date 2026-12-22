import type { Store } from '../store.ts';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { isRecord, isInteger } from '../../shared/contracts/validation.ts';
import { randomUUID, createHash } from 'node:crypto';
import { NOTE_LIMITS, normalizeNote, publicNote } from '../../shared/contracts/bot-note.ts';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const NOTE_TOOL_NAMES = ['list_notes', 'save_note', 'update_note', 'delete_note'];
export class NoteService {
  declare store: Store;
  declare now: () => number;
  declare authorization?: Authorization;
  constructor(
    store: Store,
    { now = Date.now, authorization }: { now?: () => number; authorization?: Authorization } = {},
  ) {
    this.store = store;
    this.now = now;
    this.authorization = authorization;
  }
  async trusted(botId: string) {
    if (this.store.tenantScoped) {
      if (this.authorization?.workspaceId !== this.store.workspaceId)
        throw new Error('Note authorization must match its workspace');
      await this.store.assertMembership(this.authorization);
    }
    return this.store.bot(botId);
  }
  async list(botId: string) {
    return this.store.transaction(async () => {
      await this.trusted(botId);
      const rows = await this.store.query<{
        json: import('../../shared/contracts/bot-note.ts').Note;
      }>(
        "SELECT json FROM bot_notes WHERE bot_id=$1 AND json->>'deletedAt' IS NULL ORDER BY json->>'createdAt',id",
        [botId],
      );
      return { notes: rows.map(({ json }) => publicNote(json)) };
    });
  }
  async operate(
    botId: string,
    operation: string,
    args: unknown,
    { requestId, sourceTaskId }: { requestId?: string; sourceTaskId?: string } = {},
  ) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 200)
      throw new Error('A stable note request ID is required');
    if (!['create', 'update', 'delete'].includes(operation) || !isRecord(args))
      throw new Error('Invalid note operation');
    const allowed =
      operation === 'create'
        ? ['title', 'content']
        : operation === 'update'
          ? ['id', 'version', 'title', 'content']
          : ['id', 'version'];
    if (Object.keys(args).some((key) => !allowed.includes(key)))
      throw new Error('Invalid note fields');
    let noteFields =
      operation === 'delete'
        ? undefined
        : normalizeNote({ title: args.title, content: args.content });
    if (
      operation !== 'create' &&
      (typeof args.id !== 'string' || !isInteger(args.version) || args.version < 1)
    )
      throw new Error('Note ID and current version are required');
    const fingerprint = hash({
      botId,
      operation,
      id: args.id,
      version: args.version,
      ...noteFields,
      sourceTaskId,
    });
    return this.store.transaction(async () => {
      await this.trusted(botId);
      if (sourceTaskId) {
        const source = await this.store.task(sourceTaskId);
        if (source.botId !== botId) throw new Error('Note task belongs to another bot');
        const root =
          source.rootId && source.rootId !== source.id
            ? await this.store.task(source.rootId)
            : source;
        if (root.routine?.kind === 'scheduled')
          throw new Error('Scheduled work cannot change saved notes');
      }
      const [receipt] = await this.store.query<{
        bot_id: string;
        json: { fingerprint: string; result: { id: string; version: number; deleted: boolean } };
      }>('SELECT bot_id,json FROM note_requests WHERE id=$1', [requestId]);
      if (receipt) {
        if (receipt.bot_id !== botId || receipt.json.fingerprint !== fingerprint)
          throw new Error('Note request ID was reused with different input');
        return receipt.json.result;
      }
      let previous: import('../../shared/contracts/bot-note.ts').Note | undefined;
      if (operation !== 'create') {
        const [row] = await this.store.query<{
          json: import('../../shared/contracts/bot-note.ts').Note;
        }>("SELECT json FROM bot_notes WHERE id=$1 AND bot_id=$2 AND json->>'deletedAt' IS NULL", [
          args.id,
          botId,
        ]);
        previous = row?.json;
        if (!previous) throw new Error('Note not found');
        if (previous.version !== args.version)
          throw Object.assign(new Error('This note changed. Refresh it before editing again.'), {
            code: 'note_version_conflict',
          });
      }
      if (operation !== 'delete') {
        const { notes } = await this.list(botId),
          others = notes.filter((note) => note.id !== previous?.id);
        if (
          others.length >= NOTE_LIMITS.count ||
          others.reduce((total, note) => total + note.content.length, 0) +
            noteFields!.content.length >
            NOTE_LIMITS.totalContent
        )
          throw new Error(
            'This bot has reached its saved-note limit. Shorten or delete a note first.',
          );
      }
      const now = this.now(),
        note = {
          ...previous,
          ...noteFields,
          id: previous?.id || randomUUID(),
          botId,
          version: (previous?.version || 0) + 1,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          sourceTaskId: sourceTaskId ?? null,
          ...(operation === 'delete' ? { title: '', content: '', deletedAt: now } : {}),
        };
      await this.store.query(
        'INSERT INTO bot_notes(id,bot_id,json) VALUES ($1,$2,$3) ON CONFLICT(id) DO UPDATE SET json=excluded.json',
        [note.id, botId, note],
      );
      // Receipts store identifiers, not a second permanent copy of note contents.
      const result = { id: note.id, version: note.version, deleted: operation === 'delete' };
      await this.store.query('INSERT INTO note_requests(id,bot_id,json) VALUES ($1,$2,$3)', [
        requestId,
        botId,
        { fingerprint, result },
      ]);
      return result;
    });
  }
}
