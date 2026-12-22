import type { QueryClient } from '@tanstack/react-query';
import type { LiveChange, ConversationChange } from '../../shared/contracts/live-changes.ts';
import type {
  PeopleConversation,
  PeopleConversationList,
  PeopleConversationSummary,
} from '../../shared/contracts/people-conversations.ts';
import type { SessionScope } from './session-scope.ts';

// Keep the interval stable for a tab, but spread repair reads across tabs.
const streaming = new WeakMap<SessionScope, number>();
export function repairInterval(scope: SessionScope, fallback: number) {
  return streaming.get(scope) ?? fallback;
}

const conversationKey = ['multiplayer', 'conversations'] as const;
const repairKeys = new Set([
  'workspace',
  'team-invitations',
  'bot-vault',
  'workspace-controls',
  'notes',
  'reminders',
  'routines',
  'multiplayer',
]);

export function reconcileLiveQueries(client: QueryClient) {
  void client.invalidateQueries({ predicate: (q) => repairKeys.has(String(q.queryKey[0])) });
}

type Typing = Extract<ConversationChange, { kind: 'typing' }>;
function withTyping<T extends Pick<PeopleConversationSummary, 'id' | 'typing' | 'members'>>(
  item: T,
  change: Typing,
): T {
  if (item.id !== change.id) return item;
  const person = item.members.find((member) => member.id === change.userId);
  if (!person) return item;
  const typing = (item.typing ?? []).filter((member) => member.id !== change.userId);
  if (change.active) typing.push(person);
  return { ...item, typing };
}

// A confirmed human timeline already includes its sidebar projection. Do not
// copy transcripts or replace a more recent unread position with a late result.
export function updateConversationList(client: QueryClient, conversation: PeopleConversation) {
  if (conversation.bots.length || client.getQueryState(conversationKey)?.status !== 'success')
    return false;
  const { messages, readTargetId, bots, ...summary } = conversation;
  const list = client.getQueryData<PeopleConversationList>(conversationKey);
  const old = list?.conversations.find((item) => item.id === conversation.id);
  if (!list || !old || client.isFetching({ queryKey: conversationKey, exact: true })) return false;
  if (old.updatedAt > summary.updatedAt) return true;
  if (old.updatedAt === summary.updatedAt && !old.unread && summary.unread) return true;
  const conversations = list.conversations.map((item) =>
    item.id === summary.id ? { ...summary, bots: [] } : item,
  );
  conversations.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  client.setQueryData<PeopleConversationList>(conversationKey, { conversations });
  return true;
}

// Bound to a single session's QueryClient. Hints contain no message content.
// The HTTP read remains authoritative for access, history and unread state.
export function liveQueries(scope: SessionScope, client: QueryClient) {
  let closed = false;
  const expires = new Map<string, ReturnType<typeof setTimeout>>();
  function typing(change: Typing) {
    // Never let an expiry callback restore cached content after a denied read.
    if (client.getQueryState([...conversationKey, change.id])?.status === 'success')
      client.setQueryData<PeopleConversation>(
        [...conversationKey, change.id],
        (old) => old && withTyping(old, change),
      );
    if (client.getQueryState(conversationKey)?.status === 'success')
      client.setQueryData<PeopleConversationList>(
        conversationKey,
        (old) => old && { conversations: old.conversations.map((c) => withTyping(c, change)) },
      );
  }
  return {
    connect() {
      scope.assertActive();
      if (!streaming.has(scope)) streaming.set(scope, 25000 + Math.floor(Math.random() * 5001));
      // Cover changes during initial fetch, reconnect, visibility and bot switches.
      reconcileLiveQueries(client);
    },
    disconnect() {
      if (streaming.delete(scope)) reconcileLiveQueries(client);
    },
    close() {
      closed = true;
      streaming.delete(scope);
      for (const timeout of expires.values()) clearTimeout(timeout);
      expires.clear();
    },
    apply(batch: LiveChange[]) {
      scope.assertActive();
      if (batch.includes('access')) {
        reconcileLiveQueries(client);
        return;
      }
      let inbox = false;
      for (const change of batch) {
        if (typeof change === 'string') {
          if (change === 'multiplayer')
            void client.invalidateQueries({ queryKey: ['multiplayer', 'state'] });
          else if (repairKeys.has(change)) void client.invalidateQueries({ queryKey: [change] });
          continue;
        }
        if (change.kind === 'conversation') {
          const queryKey = [...conversationKey, change.id];
          const current = client.getQueryData<PeopleConversation>(queryKey);
          if (
            change.updatedAt &&
            current &&
            !current.bots.length &&
            current.updatedAt >= change.updatedAt
          )
            continue;
          if (
            !change.updatedAt ||
            !current ||
            current.bots.length ||
            !client.getQueryCache().find({ queryKey, exact: true })?.isActive()
          )
            inbox = true;
          void client.invalidateQueries({ queryKey, exact: true }).then(() => {
            if (closed || inbox) return;
            const next = client.getQueryData<PeopleConversation>(queryKey);
            if (
              !change.updatedAt ||
              !next ||
              next.bots.length ||
              next.updatedAt < change.updatedAt ||
              client.getQueryState(queryKey)?.status !== 'success' ||
              !updateConversationList(client, next)
            )
              void client.invalidateQueries({ queryKey: conversationKey, exact: true });
          });
          continue;
        }
        typing(change);
        const key = JSON.stringify([change.id, change.userId]);
        clearTimeout(expires.get(key));
        expires.delete(key);
        if (change.active)
          expires.set(
            key,
            setTimeout(() => {
              expires.delete(key);
              typing({ ...change, active: false });
            }, 6000),
          );
      }
      if (inbox) void client.invalidateQueries({ queryKey: conversationKey, exact: true });
    },
  };
}
