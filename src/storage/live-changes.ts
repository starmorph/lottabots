import type { ConversationChange, WorkspaceTopic } from '../../shared/contracts/live-changes.ts';

export type Change = WorkspaceTopic | { companyId: string; update: ConversationChange };
type Listener = (change: Change) => void;

// Each Store belongs to one workspace. Only hints leave the transaction.
// The stream rechecks authorization before sending its own projection.
export class WorkspaceChanges {
  private listeners = new Set<Listener>();
  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  publish(change: Change) {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        /* A disconnected reader cannot undo a commit. */
      }
    }
  }
}

const tables: Record<string, WorkspaceTopic> = {
  tasks: 'progress',
  bots: 'workspace',
  chats: 'workspace',
  artifacts: 'workspace',
  desktops: 'workspace',
  bot_notes: 'notes',
  reminders: 'reminders',
  routines: 'routines',
  routine_occurrences: 'routines',
  bot_vault_secrets: 'bot-vault',
  bot_secret_requests: 'bot-vault',
  bot_action_requests: 'workspace-controls',
  bot_action_rules: 'workspace-controls',
  bot_event_triggers: 'workspace-controls',
  bot_event_deliveries: 'workspace-controls',
  bot_connection_requests: 'workspace-controls',
  workspace_catalog: 'workspace-controls',
  bot_skills: 'workspace-controls',
  multiplayer_threads: 'multiplayer',
  multiplayer_publications: 'multiplayer',
  multiplayer_members: 'multiplayer',
};
// Classify our parameterized writes, never their values. Unrecognized writes
// converge on the client's periodic repair read.
export function noteChange(changes: Set<WorkspaceTopic>, sql: string) {
  const table = /^\s*(?:insert\s+into|update|delete\s+from)\s+"?(\w+)/i
    .exec(sql)?.[1]
    ?.toLowerCase();
  if (table && Object.hasOwn(tables, table)) changes.add(tables[table]);
  return table;
}
