import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MultiplayerState } from '../../../shared/contracts/multiplayer.ts';
import { usePrivateSession } from '../../components/private-session';
import { ApiError } from '../../lib/api';
import {
  parseMultiplayerDirectory,
  parseMultiplayerPeople,
  parseMultiplayerSettings,
  parseMultiplayerState,
  parseMultiplayerThread,
  parseThreadSummary,
} from './validation';
export const multiplayerKey = ['multiplayer'] as const;
// The workspace owns the timer. Dialogs and the hub observe the same cache.
export function useMultiplayerState({ poll = false } = {}) {
  const { scope } = usePrivateSession();
  return useQuery({
    queryKey: [...multiplayerKey, 'state'],
    queryFn: async ({ signal }) =>
      parseMultiplayerState(await scope.json<unknown>('/api/multiplayer', undefined, signal)),
    refetchInterval: (query) => {
      const state = query.state.data;
      if (!poll || state?.enabled === false) return false;
      return !state ||
        state.invitations.length ||
        state.threads.some((thread) => thread.status === 'pending')
        ? 3000
        : 15000;
    },
    retry: false,
  });
}
export function useMultiplayerDirectory(query = '', enabled = true, ownerId?: string) {
  const { scope } = usePrivateSession();
  return useQuery({
    queryKey: [...multiplayerKey, 'directory', query, ownerId ?? null],
    queryFn: async ({ signal }) =>
      parseMultiplayerDirectory(
        await scope.json<unknown>(
          `/api/multiplayer/directory?query=${encodeURIComponent(query)}${ownerId === undefined ? '' : `&ownerId=${encodeURIComponent(ownerId)}`}`,
          undefined,
          signal,
        ),
      ),
    enabled,
    retry: false,
  });
}
export function useMultiplayerPeople(query = '', enabled = true) {
  const { scope } = usePrivateSession();
  return useQuery({
    queryKey: [...multiplayerKey, 'people', query],
    queryFn: async ({ signal }) =>
      parseMultiplayerPeople(
        await scope.json<unknown>(
          `/api/multiplayer/people?query=${encodeURIComponent(query)}`,
          undefined,
          signal,
        ),
      ),
    enabled,
    // Keep the last results on screen while a new search loads instead of flashing a spinner.
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
    retry: false,
  });
}
export function useMultiplayerSettings(id: string, enabled = true) {
  const { scope } = usePrivateSession();
  return useQuery({
    queryKey: [...multiplayerKey, 'settings', id],
    queryFn: async ({ signal }) =>
      parseMultiplayerSettings(
        await scope.json<unknown>(
          `/api/multiplayer/bots/${encodeURIComponent(id)}`,
          undefined,
          signal,
        ),
      ),
    enabled,
    retry: false,
  });
}
export function useMultiplayerThread(id: string) {
  const { scope } = usePrivateSession();
  return useQuery({
    queryKey: [...multiplayerKey, 'thread', id],
    queryFn: async ({ signal }) =>
      parseMultiplayerThread(
        await scope.json<unknown>(
          `/api/multiplayer/threads/${encodeURIComponent(id)}`,
          undefined,
          signal,
        ),
      ),
    refetchInterval: 1500,
    retry: false,
  });
}
export function accessLost(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}
export function useRefreshMultiplayer() {
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: multiplayerKey }),
      client.invalidateQueries({ queryKey: ['workspace'] }),
    ]);
}
/** Archiving hides a conversation from the caller's sidebar only; it stays readable. */
export function useArchiveThread() {
  const { scope } = usePrivateSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, archived }: { id: string; archived: boolean }) =>
      parseThreadSummary(
        await scope.json<unknown>(`/api/multiplayer/threads/${encodeURIComponent(id)}/archive`, {
          archived,
        }),
      ),
    onSuccess: async (summary) => {
      scope.assertActive();
      await client.cancelQueries({ queryKey: [...multiplayerKey, 'state'] });
      client.setQueryData<MultiplayerState>([...multiplayerKey, 'state'], (current) =>
        current
          ? {
              ...current,
              threads: current.threads.map((thread) =>
                thread.id === summary.id ? { ...thread, archived: summary.archived } : thread,
              ),
            }
          : current,
      );
      await client.invalidateQueries({ queryKey: multiplayerKey });
    },
    retry: false,
  });
}
