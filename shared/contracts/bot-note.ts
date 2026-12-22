import { isRecord } from './validation.ts';
export type NoteFields = { title: string; content: string };
export type Note = NoteFields & {
  id: string;
  botId: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  sourceTaskId?: string | null;
  deletedAt?: number;
};
export const NOTE_LIMITS = Object.freeze({
  count: 32,
  title: 80,
  content: 3000,
  totalContent: 24000,
});
export function normalizeNote(input: unknown): NoteFields {
  if (!isRecord(input) || Object.keys(input).some((key) => !['title', 'content'].includes(key)))
    throw new Error('Invalid note fields');
  const note: NoteFields = { title: '', content: '' };
  for (const key of ['title', 'content'] as const) {
    const value = input[key];
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      value.includes('\0') ||
      value.length > NOTE_LIMITS[key]
    )
      throw new Error(`Note ${key} must contain 1–${NOTE_LIMITS[key]} characters`);
    note[key] = value.trim();
  }
  return note;
}
export function publicNote(note: Note) {
  const { id, botId, title, content, version, createdAt, updatedAt, sourceTaskId } = note;
  return {
    id,
    botId,
    title,
    content,
    version,
    createdAt,
    updatedAt,
    ...(sourceTaskId ? { sourceTaskId } : {}),
  };
}
