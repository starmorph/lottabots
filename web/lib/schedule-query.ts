import { repairInterval } from './live-queries.ts';
import { queryOptions } from '@tanstack/react-query';
import { ApiError } from './api.ts';
import type { SessionScope } from './session-scope.ts';

function isTemporaryReadFailure(error: Error) {
  if (error instanceof ApiError) return [408, 429, 500, 502, 503, 504].includes(error.status);
  return error instanceof TypeError && error.name !== 'AbortError';
}

/** Only list GETs use this policy. Scheduling and cancellation are never replayed. */
export function scheduleQuery<T>(
  scope: SessionScope,
  resource: 'routines' | 'reminders',
  botId: string,
) {
  return queryOptions({
    queryKey: [resource, botId],
    queryFn: ({ signal }) =>
      scope.json<T>(`/api/bots/${encodeURIComponent(botId)}/${resource}`, undefined, signal),
    retry: (failureCount, error) => failureCount < 2 && isTemporaryReadFailure(error),
    retryDelay: (attempt) => 1000 * 2 ** attempt,
    refetchInterval: (query) => {
      if (query.state.error) return isTemporaryReadFailure(query.state.error) ? 30000 : false;
      return repairInterval(scope, resource === 'routines' ? 5000 : 3000);
    },
  });
}
