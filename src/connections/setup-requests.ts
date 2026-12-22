import { randomUUID } from 'node:crypto';
import type { ConnectionSetupRequest } from '../../shared/contracts/connection-request.ts';
import type { Store } from '../store.ts';
import { text } from '../store.ts';
import type { ConnectionService } from './service.ts';
import type { ConnectionContext } from './types.ts';
import { fields, identifier } from '../catalog/validation.ts';
import { workspaceOperation } from '../catalog/repository.ts';

export async function connectorCatalog(connections: ConnectionService, scope?: ConnectionContext) {
  return { plugins: (await connections.state(scope)).plugins };
}
export async function connectionRequests(store: Store, botId: string) {
  await store.bot(botId);
  return (
    await store.query<{ json: ConnectionSetupRequest }>(
      'SELECT json FROM bot_connection_requests WHERE bot_id=$1 ORDER BY id LIMIT 100',
      [botId],
    )
  ).map(({ json }) => json);
}
export async function requestConnection(
  store: Store,
  connections: ConnectionService,
  botId: string,
  value: unknown,
  requestId: string,
  scope?: ConnectionContext,
) {
  const input = fields(value, ['pluginId', 'definitionId', 'reason']);
  const pluginId = identifier(input.pluginId),
    definitionId = identifier(input.definitionId);
  const reason = text(input.reason, 'Reason', 1000);
  return workspaceOperation(store, requestId, { botId, input }, botId, async () => {
    await store.bot(botId);
    const state = await connections.state(scope);
    const plugin = state.plugins.find(({ id }) => id === pluginId);
    const definition = plugin?.connections.find(({ id }) => id === definitionId);
    if (!plugin || !definition || definition.availability !== 'available' || !definition.endpoint)
      throw new Error(
        'This app requires administrator setup or custom configuration in Connections',
      );
    const existing = (await connectionRequests(store, botId)).find(
      (item) =>
        item.pluginId === pluginId &&
        item.definitionId === definitionId &&
        item.status === 'pending',
    );
    if (existing) return existing;
    if (
      (await connectionRequests(store, botId)).filter((item) => item.status === 'pending').length >=
      20
    )
      throw new Error('Review pending connection requests first');
    await connections.install(pluginId, scope);
    // Creating a connection asserts trust. Only the user's connection dialog may do that.
    const connection = state.connections.find(
      (item) => item.pluginId === pluginId && item.definitionId === definitionId,
    );
    const request: ConnectionSetupRequest = {
      id: randomUUID(),
      botId,
      ...(connection ? { connectionId: connection.id } : {}),
      pluginId,
      definitionId,
      label: plugin.name,
      reason,
      status: 'pending',
      createdAt: Date.now(),
    };
    await store.query('INSERT INTO bot_connection_requests(id,bot_id,json) VALUES ($1,$2,$3)', [
      request.id,
      botId,
      request,
    ]);
    await store.chat(
      botId,
      'system',
      `${plugin.name} is ready to connect. Review the connection request, sign in, and choose this bot’s access. No access has been granted.`,
    );
    return request;
  });
}
export async function finishConnectionRequest(
  store: Store,
  connections: ConnectionService,
  botId: string,
  id: string,
  decision: unknown,
  scope?: ConnectionContext,
) {
  if (decision !== 'completed' && decision !== 'dismissed')
    throw new Error('Invalid connection request decision');
  return store.transaction(async () => {
    await store.bot(botId);
    const request = (await connectionRequests(store, botId)).find((item) => item.id === id);
    if (!request) throw new Error('Connection request not found');
    if (request.status !== 'pending') return request;
    let connectionId = request.connectionId;
    if (decision === 'completed') {
      const state = await connections.state(scope);
      const tools = await connections.toolsForBot(botId, scope);
      connectionId = state.connections.find(
        (connection) =>
          connection.pluginId === request.pluginId &&
          connection.definitionId === request.definitionId &&
          (!request.connectionId || connection.id === request.connectionId) &&
          tools.some((tool) => tool.connectionId === connection.id && tool.available),
      )?.id;
      if (!connectionId) throw new Error('Connect the app and grant this bot tools first');
    }
    const updated = { ...request, ...(connectionId ? { connectionId } : {}), status: decision };
    await store.query('UPDATE bot_connection_requests SET json=$2 WHERE id=$1', [id, updated]);
    return updated;
  });
}
