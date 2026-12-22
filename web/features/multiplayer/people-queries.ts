import { repairInterval, updateConversationList } from '../../lib/live-queries.ts';
import { conversationCursor, mergeConversationPage } from './conversation-page.ts';
import type { PeopleConversation } from '../../../shared/contracts/people-conversations.ts';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { SessionScope } from '../../lib/session-scope';
import { usePrivateSession } from '../../components/private-session';
import { multiplayerKey } from './queries';
import {
  parsePeopleConversation,
  parsePeopleConversationCandidates,
  parsePeopleConversationList,
} from './people-validation';
import { useRequestIdentity } from './use-request-identity';

export const peopleConversationsKey = [...multiplayerKey, 'conversations'] as const;
const path = (id: string, action = '') =>
  `/api/multiplayer/conversations/${encodeURIComponent(id)}${action ? `/${action}` : ''}`;

export function usePeopleConversations(enabled = true, { poll = false } = {}) {
  const { scope } = usePrivateSession();
  return useQuery({
    queryKey: peopleConversationsKey,
    queryFn: async ({ signal }) =>
      parsePeopleConversationList(
        await scope.json<unknown>('/api/multiplayer/conversations', undefined, signal),
      ),
    enabled,
    refetchInterval: poll ? () => repairInterval(scope, 4000) : false,
    retry: false,
  });
}
export function usePeopleConversation(id: string) {
  const { scope } = usePrivateSession();
  const client = useQueryClient();
  const queryKey = [...peopleConversationsKey, id];
  return useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const previous = client.getQueryData<PeopleConversation>(queryKey);
      const cursor = conversationCursor(previous);
      const url = path(id) + (cursor ? '?after=' + encodeURIComponent(cursor) : '');
      return mergeConversationPage(await scope.json<unknown>(url, undefined, signal), id, previous);
    },
    refetchInterval: (q) =>
      q.state.data?.bots.length || q.state.data?.typing?.length || q.state.error
        ? 1500
        : repairInterval(scope, 1500),
    retry: false,
  });
}
export function usePeopleConversationCandidates(id: string, enabled: boolean) {
  const { scope } = usePrivateSession();
  return useQuery({
    queryKey: [...peopleConversationsKey, id, 'candidates'],
    queryFn: async ({ signal }) =>
      parsePeopleConversationCandidates(
        await scope.json<unknown>(path(id, 'bots'), undefined, signal),
      ),
    enabled,
    retry: false,
  });
}
async function cacheConversation(
  client: QueryClient,
  scope: Pick<SessionScope, 'assertActive'>,
  conversation: ReturnType<typeof parsePeopleConversation>,
) {
  const key = [...peopleConversationsKey, conversation.id];
  const racing = client.isFetching({ queryKey: key, exact: true });
  await client.cancelQueries({ queryKey: key, exact: true });
  scope.assertActive();
  const current = client.getQueryData<PeopleConversation>(key);
  if (
    current &&
    !current.bots.length &&
    !conversation.bots.length &&
    current.updatedAt > conversation.updatedAt
  )
    return;
  client.setQueryData(key, conversation);
  if (racing) void client.invalidateQueries({ queryKey: key, exact: true });
  if (!updateConversationList(client, conversation))
    void client.invalidateQueries({ queryKey: peopleConversationsKey, exact: true });
}

/** Opens the direct conversation with one coworker, creating it on first use. */
export function useStartPeopleConversation() {
  const { scope } = usePrivateSession(),
    client = useQueryClient(),
    identities = useRequestIdentity();
  return useMutation({
    mutationFn: async ({
      memberIds,
      firstMessage,
    }: {
      memberIds: string[];
      firstMessage?: string;
    }) => {
      const body = { memberIds };
      const conversation = parsePeopleConversation(
        await scope.json<unknown>('/api/multiplayer/conversations', {
          ...body,
          requestId: identities.get('start', body),
        }),
      );
      if (!firstMessage) return conversation;
      const message = { content: firstMessage };
      return parsePeopleConversation(
        await scope.json<unknown>(path(conversation.id, 'messages'), {
          ...message,
          requestId: identities.get(conversation.id, message),
        }),
        conversation.id,
      );
    },
    onSuccess: async (conversation, { firstMessage }) => {
      scope.assertActive();
      identities.clear('start');
      if (firstMessage) identities.clear(conversation.id);
      await cacheConversation(client, scope, conversation);
    },
    retry: false,
  });
}
export function useConversationAction(id: string) {
  const { scope } = usePrivateSession(),
    client = useQueryClient();
  return useMutation({
    mutationFn: async ({ action, body }: { action: string; body: unknown }) => {
      const previous = client.getQueryData<PeopleConversation>([...peopleConversationsKey, id]);
      const cursor = action === 'messages' ? conversationCursor(previous) : undefined;
      const url = path(id, action) + (cursor ? '?after=' + encodeURIComponent(cursor) : '');
      return mergeConversationPage(await scope.json<unknown>(url, body), id, previous);
    },
    onSuccess: async (conversation) => {
      scope.assertActive();
      await cacheConversation(client, scope, conversation);
    },
    retry: false,
  });
}
export function useMarkConversationRead(id: string) {
  const { scope } = usePrivateSession(),
    client = useQueryClient();
  return useMutation({
    mutationFn: async (readThroughId: string) =>
      scope.json<unknown>(path(id, 'read'), { readThroughId }),
    onSuccess: async (_, target) => {
      scope.assertActive();
      const key = [...peopleConversationsKey, id];
      const current = client.getQueryData<PeopleConversation>(key);
      if (
        current &&
        !current.bots.length &&
        current.readTargetId === target &&
        client.getQueryState(key)?.status === 'success'
      ) {
        const read = { ...current, unread: false };
        client.setQueryData(key, read);
        if (updateConversationList(client, read)) return;
      }
      await client.invalidateQueries({ queryKey: peopleConversationsKey, exact: true });
    },
    retry: false,
  });
}
