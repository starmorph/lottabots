import {repairInterval} from '../lib/live-queries';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePrivateSession } from './private-session';
import { deferredDialog } from './deferred';
import type { ConnectionSetupRequest } from '../../shared/contracts/connection-request';
import type { WorkspaceControls } from '../../shared/contracts/workspace-controls';
import './workspace-tools.css';

const ConnectionsDialog = deferredDialog(
  'connections',
  async () => (await import('../features/connections')).ConnectionsDialog,
);

export function ActionCards({ bot }: { bot: { id: string; name: string } }) {
  const { scope } = usePrivateSession();
  const client = useQueryClient();
  const [connecting, setConnecting] = useState<ConnectionSetupRequest | null>(null);
  const query = useQuery({
    queryKey: ['workspace-controls', bot.id],
    queryFn: () => scope.json<WorkspaceControls>(`/api/bots/${bot.id}/workspace-tools`),
    refetchInterval: ()=>repairInterval(scope,5000),
  });
  const act = useMutation({
    mutationFn: ({ path, decision }: { path: string; decision: string }) =>
      scope.json(`/api/bots/${bot.id}/${path}`, { decision }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['workspace-controls', bot.id] });
      await client.invalidateQueries({ queryKey: ['workspace'] });
    },
  });
  const pending =
    query.data?.approvals.filter(
      (request) => request.status === 'pending' && request.expiresAt > Date.now(),
    ) ?? [];
  const approved =
    query.data?.approvals.filter(
      (request) =>
        request.status === 'approved' &&
        request.expiresAt > Date.now() &&
        request.policyVersion === query.data.policy.version,
    ) ?? [];
  const connections =
    query.data?.connections.filter((request) => request.status === 'pending') ?? [];
  if (!pending.length && !approved.length && !connections.length && !act.error) return null;
  return (
    <section className="workspace-request-cards" aria-label="Requests for your review">
      {pending.map((request) => (
        <article className="workspace-tool-card" key={request.id}>
          <strong>Review {request.tool.replaceAll('_', ' ')}</strong>
          <p>
            {bot.name} has not executed this action. Approval permits one matching attempt after you
            send a new message.
          </p>
          <details>
            <summary>Exact action details</summary>
            <pre>{JSON.stringify(request.args, null, 2)}</pre>
          </details>
          <div className="workspace-tool-actions">
            <button
              type="button"
              className="button primary"
              disabled={act.isPending || query.isError}
              onClick={() =>
                act.mutate({ path: `action-requests/${request.id}`, decision: 'approve' })
              }
            >
              Approve once
            </button>
            <button
              type="button"
              className="button"
              disabled={act.isPending || query.isError}
              onClick={() =>
                act.mutate({ path: `action-requests/${request.id}`, decision: 'deny' })
              }
            >
              Deny
            </button>
          </div>
        </article>
      ))}
      {approved.map((request) => (
        <article className="workspace-tool-card" key={request.id}>
          <strong>Approved once: {request.tool.replaceAll('_', ' ')}</strong>
          <p>Send a new message to ask {bot.name} to continue. Nothing runs automatically.</p>
          <details>
            <summary>Exact action details</summary>
            <pre>{JSON.stringify(request.args, null, 2)}</pre>
          </details>
          <button
            type="button"
            className="button"
            disabled={act.isPending}
            onClick={() => act.mutate({ path: `action-requests/${request.id}`, decision: 'deny' })}
          >
            Revoke approval
          </button>
        </article>
      ))}
      {connections.map((request) => (
        <article className="workspace-tool-card" key={request.id}>
          <strong>
            Connect {request.label} for {bot.name}
          </strong>
          <p>{request.reason}</p>
          <p>Sign in and select this bot’s tools in Connections.</p>
          <div className="workspace-tool-actions">
            <button className="button primary" type="button" onClick={() => setConnecting(request)}>
              Open connections
            </button>
            <button
              className="button"
              type="button"
              disabled={act.isPending}
              onClick={() =>
                act.mutate({ path: `connection-requests/${request.id}`, decision: 'completed' })
              }
            >
              Check setup
            </button>
            <button
              className="button"
              type="button"
              disabled={act.isPending}
              onClick={() =>
                act.mutate({ path: `connection-requests/${request.id}`, decision: 'dismissed' })
              }
            >
              Dismiss
            </button>
          </div>
        </article>
      ))}
      {act.error && (
        <p role="alert" className="error">
          {act.error.message}
        </p>
      )}
      {query.isError && (
        <p role="alert" className="error">
          Could not refresh requests. Reload before reviewing.
        </p>
      )}
      {connecting && (
        <ConnectionsDialog
          bots={[bot]}
          setupTarget={connecting}
          onClose={() => setConnecting(null)}
        />
      )}
    </section>
  );
}
