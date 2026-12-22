import { record } from '../../shared/contracts/validation.ts';
import type { ConnectionScope, ConnectionContext } from './types.ts';
import { ConnectionError } from './http.ts';

export function connectionScope(value: unknown): ConnectionScope | undefined {
  if (value === undefined) return undefined;
  const scope = record(value);
  if (scope === undefined) return undefined;
  if (
    !scope ||
    (['workspaceId', 'userId'] as const).some(
      (key) => typeof scope[key] !== 'string' || !scope[key] || (scope[key] as string).length > 200,
    )
  )
    throw new ConnectionError('invalid_configuration', 'Connections require a hub and user scope.');
  return Object.freeze({
    workspaceId: scope.workspaceId as string,
    userId: scope.userId as string,
  });
}

export function assertConnectionScope(
  scope: ConnectionScope | undefined,
  context: ConnectionContext | undefined,
) {
  if (
    scope &&
    (!context || context.workspaceId !== scope.workspaceId || context.userId !== scope.userId)
  )
    throw new ConnectionError(
      'forbidden',
      'This connection belongs to a different Bot Hub or user.',
    );
}
