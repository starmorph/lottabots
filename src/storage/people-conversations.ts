import type { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import type { AvatarRecipe } from '../../shared/contracts/avatar.ts';
import type { MultiplayerPerson } from '../../shared/contracts/multiplayer.ts';
import type { Store } from '../store.ts';
import { identifier } from '../tenancy/schema.ts';

export const PEOPLE_CONVERSATION_TABLES = [
  'multiplayer_conversations',
  'multiplayer_conversation_messages',
] as const;

/**
 * A conversation row lives in its creator's workspace. Members read it through a
 * SELECT-only policy; every write re-enters the creator's workspace after the
 * service has checked membership under the writer's own read policy.
 */
export async function createPeopleConversationTables(client: Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS multiplayer_conversations (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      company_id TEXT NOT NULL REFERENCES tenant_companies(id),
      created_by_user_id TEXT NOT NULL REFERENCES tenant_users(id),
      member_user_ids TEXT[] NOT NULL,
      member_workspace_ids TEXT[] NOT NULL,
      direct_key TEXT,
      request_id TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      json JSONB NOT NULL,
      UNIQUE(workspace_id,id),
      UNIQUE(workspace_id,created_by_user_id,request_id),
      FOREIGN KEY(workspace_id,created_by_user_id) REFERENCES tenant_workspaces(id,owner_user_id),
      CHECK(cardinality(member_user_ids) BETWEEN 2 AND 20),
      CHECK(cardinality(member_user_ids)=cardinality(member_workspace_ids)),
      CHECK(created_by_user_id=ANY(member_user_ids) AND workspace_id=ANY(member_workspace_ids)),
      CHECK(direct_key IS NULL OR cardinality(member_user_ids)=2)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS multiplayer_conversations_direct
      ON multiplayer_conversations(company_id,direct_key) WHERE direct_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS multiplayer_conversations_members
      ON multiplayer_conversations USING GIN(member_workspace_ids);
    CREATE INDEX IF NOT EXISTS multiplayer_conversations_updated
      ON multiplayer_conversations(workspace_id,updated_at);
    CREATE TABLE IF NOT EXISTS multiplayer_conversation_messages (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      conversation_id TEXT NOT NULL,
      FOREIGN KEY(workspace_id,conversation_id)
        REFERENCES multiplayer_conversations(workspace_id,id) ON DELETE CASCADE,
      author_user_id TEXT NOT NULL REFERENCES tenant_users(id),
      request_id TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      json JSONB NOT NULL,
      UNIQUE(conversation_id,author_user_id,request_id)
    );
    CREATE INDEX IF NOT EXISTS multiplayer_conversation_messages_order
      ON multiplayer_conversation_messages(conversation_id,created_at);
  `);
}

/** Members in the conversation's company may read it; nobody else gains SELECT. */
export async function securePeopleConversationReads(
  client: Client,
  runtimeRole: string,
): Promise<void> {
  const viewer = "nullif(current_setting('app.workspace_id',true),'')";
  const reads: Record<(typeof PEOPLE_CONVERSATION_TABLES)[number], string> = {
    multiplayer_conversations: `${viewer}=ANY(member_workspace_ids) AND EXISTS (
      SELECT 1 FROM tenant_company_memberships cm JOIN tenant_companies c ON c.id=cm.company_id
      JOIN tenant_users u ON u.id=cm.user_id JOIN tenant_workspaces w ON w.id=cm.workspace_id
      JOIN tenant_memberships m ON m.workspace_id=w.id AND m.user_id=u.id
      WHERE cm.workspace_id=${viewer} AND cm.company_id=multiplayer_conversations.company_id
        AND cm.active AND c.active AND u.active AND w.active AND m.active)`,
    multiplayer_conversation_messages: `EXISTS(SELECT 1 FROM multiplayer_conversations c
      WHERE c.id=multiplayer_conversation_messages.conversation_id)`,
  };
  for (const [table, predicate] of Object.entries(reads))
    await client.query(`DROP POLICY IF EXISTS multiplayer_read ON ${identifier(table)};
      CREATE POLICY multiplayer_read ON ${identifier(table)} FOR SELECT TO ${identifier(runtimeRole)} USING (${predicate});`);
}

export type ConversationBotLink = {
  botId: string;
  name: string;
  avatar?: AvatarRecipe;
  addedBy: string;
  addedAt: number;
  threadId?: string;
  /** The person whose request created the bot thread; participant sync uses their authority. */
  requesterId?: string;
  /** Messages up to this time were already given to the bot as context. */
  seenUntil?: number;
};
export type ConversationData = {
  title: string;
  members: MultiplayerPerson[];
  bots: ConversationBotLink[];
  digest: string;
  lastMessage?: string;
  lastAuthorId?: string;
  reads?: Record<string, number>;
};
export type ConversationRow = {
  id: string;
  workspace_id: string;
  company_id: string;
  created_by_user_id: string;
  member_user_ids: string[];
  member_workspace_ids: string[];
  direct_key: string | null;
  request_id: string;
  created_at: string;
  updated_at: string;
  json: ConversationData;
};
export type ConversationMessageData = {
  content: string;
  author: MultiplayerPerson;
  digest: string;
  botId?: string;
  botName?: string;
  event?: 'bot-added' | 'bot-removed';
  /** Server-only: the exact prompt sent to the bot, frozen so retries stay idempotent. */
  botPrompt?: string;
  delivered?: boolean;
  /** A retry may only address the exact same link and operation. */
  delivery?: {
    addedAt: number;
    previousThreadId?: string;
    targetThreadId?: string;
    contextThrough: number;
  };
};
export type ConversationMessageRow = {
  id: string;
  conversation_id: string;
  author_user_id: string;
  request_id: string;
  created_at: string;
  json: ConversationMessageData;
};
type Queries = Pick<Store, 'query'>;

export function directKey(userIds: readonly string[]): string {
  return [...userIds].sort().join(':');
}
export async function findConversation(
  store: Queries,
  id: string,
  lock = false,
): Promise<ConversationRow | undefined> {
  const [row] = await store.query<ConversationRow>(
    `SELECT * FROM multiplayer_conversations WHERE id=$1${lock ? ' FOR UPDATE' : ''}`,
    [id],
  );
  return row;
}
export async function findDirectConversation(
  store: Queries,
  companyId: string,
  key: string,
): Promise<ConversationRow | undefined> {
  const [row] = await store.query<ConversationRow>(
    'SELECT * FROM multiplayer_conversations WHERE company_id=$1 AND direct_key=$2',
    [companyId, key],
  );
  return row;
}
export async function findCreatedConversation(
  store: Queries,
  userId: string,
  requestId: string,
): Promise<ConversationRow | undefined> {
  const [row] = await store.query<ConversationRow>(
    'SELECT * FROM multiplayer_conversations WHERE created_by_user_id=$1 AND request_id=$2',
    [userId, requestId],
  );
  return row;
}
/** Row security narrows this to conversations the caller's workspace may read. */
export async function listConversations(store: Queries, limit = 100): Promise<ConversationRow[]> {
  return store.query<ConversationRow>(
    'SELECT * FROM multiplayer_conversations ORDER BY updated_at DESC, id LIMIT $1',
    [limit],
  );
}
export async function insertConversation(
  store: Queries,
  row: Omit<ConversationRow, 'id' | 'workspace_id' | 'created_at' | 'updated_at'> & {
    workspaceId: string;
    now: number;
  },
): Promise<ConversationRow> {
  const [saved] = await store.query<ConversationRow>(
    `INSERT INTO multiplayer_conversations(id,workspace_id,company_id,created_by_user_id,member_user_ids,member_workspace_ids,direct_key,request_id,created_at,updated_at,json)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10) RETURNING *`,
    [
      randomUUID(),
      row.workspaceId,
      row.company_id,
      row.created_by_user_id,
      row.member_user_ids,
      row.member_workspace_ids,
      row.direct_key,
      row.request_id,
      row.now,
      row.json,
    ],
  );
  return saved;
}
export async function updateConversation(
  store: Queries,
  id: string,
  json: ConversationData,
  updatedAt?: number,
): Promise<void> {
  await store.query(
    updatedAt === undefined
      ? 'UPDATE multiplayer_conversations SET json=$2 WHERE id=$1'
      : 'UPDATE multiplayer_conversations SET json=$2,updated_at=greatest(updated_at,$3) WHERE id=$1',
    updatedAt === undefined ? [id, json] : [id, json, updatedAt],
  );
}
export async function conversationReadTime(
  store: Queries,
  conversationId: string,
  messageId: string,
): Promise<number | undefined> {
  const [message] = await store.query<{ created_at: string }>(
    `SELECT created_at FROM multiplayer_conversation_messages WHERE conversation_id=$1 AND id=$2 AND json->>'delivered' IS DISTINCT FROM 'false'`,
    [conversationId, messageId],
  );
  return message ? Number(message.created_at) : undefined;
}

export async function findConversationMessage(
  store: Queries,
  conversationId: string,
  authorId: string,
  requestId: string,
): Promise<ConversationMessageRow | undefined> {
  const [row] = await store.query<ConversationMessageRow>(
    'SELECT * FROM multiplayer_conversation_messages WHERE conversation_id=$1 AND author_user_id=$2 AND request_id=$3',
    [conversationId, authorId, requestId],
  );
  return row;
}
export async function insertConversationMessage(
  store: Queries & { workspaceId?: string },
  conversation: Pick<ConversationRow, 'id' | 'workspace_id'>,
  authorId: string,
  requestId: string,
  json: ConversationMessageData,
  now: number,
): Promise<void> {
  await store.query(
    'INSERT INTO multiplayer_conversation_messages(id,workspace_id,conversation_id,author_user_id,request_id,created_at,json) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), conversation.workspace_id, conversation.id, authorId, requestId, now, json],
  );
}
export async function publishConversationMessage(
  store: Queries,
  id: string,
  createdAt: number,
): Promise<void> {
  await store.query(
    `UPDATE multiplayer_conversation_messages SET created_at=$2, json=jsonb_set(json,'{delivered}','true') WHERE id=$1`,
    [id, createdAt],
  );
}
export async function deleteConversationMessage(store: Queries, id: string): Promise<void> {
  await store.query('DELETE FROM multiplayer_conversation_messages WHERE id=$1', [id]);
}
// Include the anchor so an unknown, foreign or too-old cursor can safely
// fall back to the same bounded snapshot as a first visit.
export async function conversationTail(
  store: Queries,
  conversationId: string,
  after: string,
  limit: number,
) {
  const rows = await store.query<ConversationMessageRow>(
    `SELECT * FROM multiplayer_conversation_messages
    WHERE conversation_id=$1 AND json->>'delivered' IS DISTINCT FROM 'false'
    AND (created_at,id)>=(SELECT created_at,id FROM multiplayer_conversation_messages
       WHERE conversation_id=$1 AND id=$2 AND json->>'delivered' IS DISTINCT FROM 'false')
    ORDER BY created_at DESC,id DESC LIMIT $3`,
    [conversationId, after, limit],
  );
  if (rows.at(-1)?.id !== after) return undefined;
  rows.pop();
  return rows.reverse();
}

export async function conversationMessages(
  store: Queries,
  conversationId: string,
  limit = 500,
): Promise<ConversationMessageRow[]> {
  const rows = await store.query<ConversationMessageRow>(
    `SELECT * FROM multiplayer_conversation_messages WHERE conversation_id=$1 AND json->>'delivered' IS DISTINCT FROM 'false' ORDER BY created_at DESC, id DESC LIMIT $2`,
    [conversationId, limit],
  );
  return rows.reverse();
}
