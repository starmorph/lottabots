import { useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { usePrivateSession } from './private-session';

export function useWorkspaceMutation<T = unknown>() {
  const { scope } = usePrivateSession();
  const client = useQueryClient();
  const ticket = useRef({ key: '', id: crypto.randomUUID() });
  return useMutation({
    mutationFn: async ({
      path,
      body,
      receipt = true,
    }: {
      path: string;
      body: Record<string, unknown>;
      receipt?: boolean;
    }): Promise<T> => {
      const key = JSON.stringify({ path, body });
      if (ticket.current.key !== key) ticket.current = { key, id: crypto.randomUUID() };
      const result = await scope.json<T>(path, {
        ...body,
        ...(receipt ? { requestId: ticket.current.id } : {}),
      });
      scope.assertActive();
      ticket.current = { key: '', id: crypto.randomUUID() };
      return result;
    },
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['workspace'] }),
        client.invalidateQueries({ queryKey: ['workspace-library'] }),
        client.invalidateQueries({ queryKey: ['project-drives'] }),
        client.invalidateQueries({ queryKey: ['workspace-controls'] }),
        client.invalidateQueries({ queryKey: ['routines'] }),
      ]);
    },
  });
}
