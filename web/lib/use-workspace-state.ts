import { repairInterval } from './live-queries.ts';
import { useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { usePrivateSession } from '../components/private-session';
import type { Workspace } from './api';
import { useBotProgress } from './use-bot-progress';
import { mergeBotProgress } from './bot-progress';
import { workspaceRefreshInterval } from './workspace-refresh';

// The cache holds only canonical server data. Compose streamed partial replies
// for the selected bot without publishing them to mutations or other observers.
export function useWorkspaceState(selectedId: string | undefined) {
  const session = usePrivateSession();
  const api = session.scope.json;
  const client = useQueryClient();
  const progressConnected = useRef(false);
  const query = useQuery({
    queryKey: ['workspace'],
    queryFn: ({ signal }) => api<Workspace>('/api/state', undefined, signal),
    refetchInterval: (q) =>
      workspaceRefreshInterval(
        q.state.data?.bots,
        q.state.error,
        progressConnected.current,
        repairInterval(session.scope, 0),
      ),
  });
  const selectedCanonical =
    query.data?.bots.find((b) => b.id === selectedId) || query.data?.bots[0];
  const { progress, connected } = useBotProgress(
    selectedCanonical?.id,
    session.scope,
    () => {
      void client.invalidateQueries({ queryKey: ['workspace'] });
    },
    session.invalidate,
  );
  progressConnected.current = connected;
  const view = useMemo(() => mergeBotProgress(query.data, progress), [query.data, progress]);
  const avatarBot = view?.bots.find((b) => b.id === selectedId) || view?.bots[0];
  return { query, view, avatarBot };
}
