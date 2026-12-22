import { createHmac } from 'node:crypto';
import { isInteger, record } from '../../shared/contracts/validation.ts';
import { equal } from '../session.ts';
import { tenantContext, type Authorization } from './capability.ts';

// Render assigns the web URL after provisioning. The web service depends on
// the Workflow slug, so a reverse Blueprint reference would create a cycle.
// Sign with the root bridge secret, never the bearer sent to a workspace.
function signature(
  secret: string,
  scope: Authorization,
  route: string,
  origin: string,
  expires: number,
) {
  return createHmac('sha256', secret)
    .update(
      JSON.stringify([
        'render-bots-callback-v1',
        scope.userId,
        scope.workspaceId,
        scope.authorizationVersion,
        route,
        origin,
        expires,
      ]),
    )
    .digest('hex');
}
export function hostedOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === 'https:' &&
    url.origin === value &&
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  );
}
export function workflowScope(
  scope: Authorization,
  secret: string,
  origin: string,
  name: string,
  id: unknown,
) {
  if (!hostedOrigin(origin) || secret.length < 32 || typeof id !== 'string' || !id)
    throw Error('Invalid Workflow callback configuration');
  const route =
    name === 'run-bot'
      ? 'tasks/' + id
      : name === 'start-workspace'
        ? id
        : name === 'inspect-drive' || name === 'edit-drive'
          ? 'drive-reads/' + id
          : null;
  if (!route) throw Error('Unsupported Workflow callback');
  // Longer than the longest desktop run (3900 seconds), bounded even if queued.
  const expires = Date.now() + 2 * 60 * 60 * 1000;
  return {
    ...scope,
    callback: { origin, expires, proof: signature(secret, scope, route, origin, expires) },
  };
}
export function callbackOrigin(env: NodeJS.ProcessEnv, rawScope: unknown, route: string) {
  // Retain explicit configuration for manual installations and local development.
  const configured = env.RELAY_URL || env.PUBLIC_URL;
  if (configured) return configured.replace(/\/$/, '');
  const scope = tenantContext(rawScope);
  const { origin, expires, proof } = record(record(rawScope).callback);
  const secret = env.BRIDGE_SECRET;
  if (
    !secret ||
    secret.length < 32 ||
    !hostedOrigin(origin) ||
    !isInteger(expires) ||
    expires <= Date.now() ||
    !equal(proof, signature(secret, scope, route, origin, expires))
  )
    throw Error('Missing or invalid signed Workflow callback');
  return origin;
}
