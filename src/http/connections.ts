import { githubGrant } from '../../shared/contracts/github.ts';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConnectionContext } from '../connections/types.ts';
import type { OperatorSession } from '../runtime-types.ts';
import { secret } from '../session.ts';
import type { RouteContext } from './context.ts';
import { json, optionalBoolean, optionalString, stringArray, stringField } from './primitives.ts';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export async function connectionsRoutes(
  context: Pick<
    RouteContext,
    'config' | 'connections' | 'owned' | 'requestData' | 'connectorFlows' | 'flowCookie'
  >,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  operatorSession: OperatorSession,
  principal?: ConnectionContext,
): Promise<boolean> {
  const { config, connections, owned, requestData, connectorFlows, flowCookie } = context;
  if (path === '/api/connections' && req.method === 'GET')
    return json(res, 200, await owned(() => connections.state(principal)));
  if (path === '/api/plugins/install' && req.method === 'POST') {
    const input = await requestData(req, 10000);
    return json(
      res,
      200,
      await owned(() => connections.install(stringField(input.pluginId, 'Plugin ID'), principal)),
    );
  }
  if (path === '/api/connections' && req.method === 'POST') {
    const input = await requestData(req, 10000);
    return json(
      res,
      201,
      await owned(() =>
        connections.create(
          {
            pluginId: stringField(input.pluginId, 'Plugin ID'),
            botId: optionalString(input.botId, 'Bot ID'),
            definitionId: stringField(input.definitionId, 'Definition ID'),
            authProfile: stringField(input.authProfile, 'Auth profile'),
            name: optionalString(input.name, 'Name'),
            endpoint: optionalString(input.endpoint, 'Endpoint'),
            trusted: optionalBoolean(input.trusted, 'Trusted'),
          },
          principal,
        ),
      ),
    );
  }
  const repos = /^\/api\/connections\/([a-f0-9-]+)\/repositories$/.exec(path);
  if (repos && req.method === 'GET')
    return json(res, 200, await connections.githubRepositories(repos[1], principal));
  if (repos && req.method === 'POST') {
    const input = await requestData(req, 100000);
    return json(
      res,
      200,
      await connections.selectGithubRepositories(repos[1], input.repositoryIds, principal),
    );
  }
  const access = /^\/api\/connections\/([a-f0-9-]+)\/github-access$/.exec(path);
  if (access && req.method === 'POST') {
    const input = await requestData(req, 100000);
    return json(
      res,
      200,
      await owned(() => connections.saveGithubAccess(access[1], input, principal)),
    );
  }
  const connectionRoute =
    /^\/api\/connections\/([a-f0-9-]+)\/(connect|check|disconnect|grants)$/.exec(path);
  if (connectionRoute && req.method === 'POST') {
    const [, id, op] = connectionRoute,
      input = await requestData(req, 100000);
    if (op === 'connect') {
      const result = await connections.connect(id, {
        clientId: optionalString(input.clientId, 'Client ID'),
        apiKey: optionalString(input.apiKey, 'API key'),
        trustedAuthorizationOrigins: stringArray(input.trustedAuthorizationOrigins),
        sessionId: operatorSession.id,
        sessionExpiresAt: operatorSession.expiresAt,
        ...principal,
      });
      if ('authorizationUrl' in result && result.authorizationUrl) {
        const token = secret();
        connectorFlows.set(digest(token), {
          connectionId: id,
          id: operatorSession.id,
          sessionId: operatorSession.id,
          sessionExpiresAt: operatorSession.expiresAt,
          expiresAt: Date.now() + 10 * 60_000,
          ...(config.tenantScope || {}),
        });
        res.setHeader('Set-Cookie', flowCookie(token));
      }
      return json(res, 200, result);
    }
    if (op === 'check') return json(res, 200, await connections.check(id, principal));
    if (op === 'disconnect')
      return json(res, 200, await owned(() => connections.disconnect(id, principal)));
    if (op === 'grants')
      return json(
        res,
        200,
        await owned(() =>
          connections.grant(
            id,
            {
              botId: stringField(input.botId, 'Bot ID'),
              tools:
                stringArray(input.tools) ??
                (() => {
                  throw new Error('Select tools discovered on this connection.');
                })(),
              allowWrites: optionalBoolean(input.allowWrites, 'Write access'),
              ...(input.repositoryIds === undefined && input.gitAccess === undefined
                ? {}
                : githubGrant(input)),
            },
            principal,
          ),
        ),
      );
  }

  return false;
}
