import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteContext } from './context.ts';
import { json } from './primitives.ts';
import { exploreOnboarding, onboardingContext } from '../onboarding/service.ts';
export async function onboardingRoutes(
  context: Pick<RouteContext, 'store' | 'config' | 'owned' | 'requestData'>,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const route = /^\/api\/bots\/([a-z0-9-]{1,128})\/onboarding(\/explored)?$/.exec(path);
  if (!route) return false;
  if (req.method === 'GET' && !route[2]) {
    const snapshot = await context.owned(() =>
      onboardingContext(context.store, route[1], context.config.tenantScope),
    );
    return json(res, snapshot ? 200 : 404, snapshot ?? { error: 'Onboarding guide not found' });
  }
  if (req.method === 'POST' && route[2]) {
    const input = await context.requestData(req, 1000);
    return json(
      res,
      200,
      await context.owned(() =>
        exploreOnboarding(context.store, route[1], input, context.config.tenantScope),
      ),
    );
  }
  return false;
}
