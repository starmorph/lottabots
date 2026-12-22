import { privateResponseHeaders, acceptsOperatorRequest } from '../http/request-policy.ts';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Authorization } from '../tenancy/capability.ts';
import { hostedOrigin } from '../tenancy/workflow-callback.ts';
import { tenantContext } from '../tenancy/capability.ts';
import { verifiedClientAddress } from '../identity/client-address.ts';
import { record } from '../../shared/contracts/validation.ts';
import { data, json } from '../http/primitives.ts';
import { isModelProvider } from '../../shared/contracts/model-settings.ts';
import type { TeamClient } from './client.ts';
import { deploymentSettings } from './deployment.ts';

export function linkDigest(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(value))
    throw Error('Invalid invitation');
  return createHash('sha256').update(value).digest('hex');
}
export function firstRun(
  service: TeamClient,
  origin: string,
  provider: string,
  gatewaySecret: string,
  installed: () => void,
  guided?: { workspaceId?: string },
) {
  const attempts = new Map<string, number>();
  let reset = 0,
    done = false;
  return createServer((req, res) => {
    void (async () => {
      privateResponseHeaders(res);
      if (req.method === 'GET' && req.url === '/api/auth/session') {
        json(res, 401, {});
        return;
      }
      if (req.method === 'GET' && req.url === '/api/auth/config') {
        json(res, 200, {
          mode: 'setup',
          provider,
          ...(guided && { guided: true, needsWorkspace: !guided.workspaceId }),
        });
        return;
      }
      if (done || req.method !== 'POST' || req.url !== '/api/setup') {
        json(res, 404, {});
        return;
      }
      if (!acceptsOperatorRequest(req, '/api/setup', [origin])) {
        json(res, 403, {});
        return;
      }
      if (Date.now() >= reset) {
        reset = Date.now() + 60000;
        attempts.clear();
      }
      const address = verifiedClientAddress(req, gatewaySecret),
        count = attempts.get(address) || 0;
      if (count >= 5 || attempts.size >= 1024) {
        json(res, 429, { error: 'Try again in a minute.' });
        return;
      }
      attempts.set(address, count + 1);
      try {
        const input = record(await data(req, 2048));
        const { code, name, company, subject } = input;
        const profile = { code, name, company, subject };
        const result = await service(
          guided
            ? {
                ...profile,
                action: 'install-guided',
                deployment: deploymentSettings({
                  workspaceId: guided.workspaceId ?? input.workspaceId,
                  provider: input.provider === undefined ? provider : input.provider,
                }),
              }
            : { action: 'install', ...profile },
        );
        if (result.ok !== true) throw Error('Setup failed');
        done = true;
        if (res.destroyed) {
          installed();
          return;
        }
        res.once('close', installed);
        json(res, 200, { ok: true });
      } catch {
        json(res, 400, {
          error:
            'Setup could not be confirmed. Check the setup code and names. If setup was interrupted, check the database before trying again.',
        });
      }
    })().catch(() => res.destroy());
  });
}

export async function invitations(
  req: IncomingMessage,
  res: ServerResponse,
  service: TeamClient,
  session: Authorization,
  origin: string,
  setup: { provider?: string; enabled: boolean; canManageTasks: boolean },
) {
  const scope = tenantContext(session);
  try {
    if (req.method === 'GET') {
      const result = await service({ action: 'list', scope });
      if (result.owner !== true) return json(res, 200, { owner: false, links: [] });
      if (
        typeof result.team !== 'string' ||
        !Array.isArray(result.links) ||
        !Array.isArray(result.members)
      )
        return json(res, 503, { error: 'Update the private team service to load team setup.' });
      return json(res, 200, {
        owner: true,
        team: result.team,
        links: result.links,
        members: result.members,
        local: !hostedOrigin(origin),
        provider: isModelProvider(setup.provider) ? setup.provider : null,
        enabled: setup.enabled,
        canManageTasks: setup.canManageTasks,
      });
    }
    if (req.method !== 'POST' || !req.headers['x-render-bots-session'])
      return json(res, 403, { error: 'Current session required' });
    const input = record(await data(req, 1024));
    if (input.action === 'rename') {
      const result = await service({ action: 'rename', scope, name: input.name });
      if (result.owner === true) return json(res, 200, { ok: true });
    }
    if (input.action === 'create') {
      const token = randomBytes(32).toString('base64url');
      const result = await service({
        action: 'create',
        scope,
        label: input.label,
        digest: linkDigest(token),
      });
      if (result.owner === true)
        return json(res, 201, { id: result.id, url: origin + '/#invite=' + token });
    }
    if (input.action === 'revoke') {
      const result = await service({ action: 'revoke', scope, id: input.id });
      if (result.owner === true) return json(res, 200, { ok: true });
    }
    return json(res, 403, { error: 'Only the installation owner can manage invitations.' });
  } catch {
    return json(res, 400, {
      error: 'Unable to update the team. Check your input and the team service.',
    });
  }
}
