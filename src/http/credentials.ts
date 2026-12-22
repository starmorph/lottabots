import type { OperatorSession } from '../runtime-types.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteContext } from './context.ts';
import { CredentialError } from '../credentials/validation.ts';
import { json } from './primitives.ts';
export async function credentialRoutes(
  context: Pick<RouteContext, 'lab' | 'requestData' | 'submissions'>,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  session: OperatorSession,
) {
  const route =
    /^\/api\/bots\/([a-z0-9-]+)\/credentials(?:\/(challenge|setup|create|update|delete|reconcile))?$/.exec(
      path,
    );
  if (!route) return false;
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET' && !route[2])
      return json(res, 200, await context.lab.credentials.state(route[1]));
    if (req.method === 'POST' && route[2]) {
      const input = await context.requestData(req, 24000);
      if (route[2] === 'challenge') await context.lab.store.bot(route[1]);
      const submission = await context.submissions(
        session,
        route[1],
        'credentials',
        route[2],
        input,
      );
      if (submission.challenge) return json(res, 200, submission.challenge);
      return json(
        res,
        200,
        await context.lab.credentials.operate(route[1], route[2], submission.payload),
      );
    }
    return json(res, 405, { error: 'Method not allowed' });
  } catch (error) {
    // Never reflect parsing errors or provider bodies containing user-submitted values.
    return json(res, 400, {
      error:
        error instanceof CredentialError
          ? error.message
          : 'Credential request failed. Stop the bot’s sandbox before making changes and check your access.',
      code: error instanceof CredentialError ? error.code : 'credential_request_failed',
    });
  }
}
