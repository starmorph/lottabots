import { record } from './validation.ts';

export const workspaceTopics = [
  'workspace',
  'progress',
  'bot-vault',
  'workspace-controls',
  'notes',
  'reminders',
  'routines',
  'multiplayer',
  'access',
] as const;
export type WorkspaceTopic = (typeof workspaceTopics)[number];
export type ConversationChange =
  | { kind: 'conversation'; id: string; updatedAt?: number }
  | { kind: 'typing'; id: string; userId: string; active: boolean };
export type LiveChange = WorkspaceTopic | ConversationChange;

function isTopic(value: unknown): value is WorkspaceTopic {
  return workspaceTopics.some((topic) => topic === value);
}
export function parseLiveChanges(input: unknown): LiveChange[] {
  if (!Array.isArray(input) || input.length > 64) throw new Error('Invalid change set');
  return input.map((item: unknown): LiveChange => {
    if (isTopic(item)) return item;
    const { kind, id, userId, active, updatedAt } = record(item);
    if (typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      if (kind === 'conversation') {
        if (updatedAt === undefined) return { kind, id };
        if (typeof updatedAt === 'number' && Number.isSafeInteger(updatedAt) && updatedAt > 0)
          return { kind, id, updatedAt };
      }
      if (
        kind === 'typing' &&
        typeof userId === 'string' &&
        userId.length > 0 &&
        userId.length <= 128 &&
        typeof active === 'boolean'
      )
        return { kind, id, userId, active };
    }
    throw new Error('Invalid live change');
  });
}
