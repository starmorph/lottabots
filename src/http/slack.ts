import type { IncomingMessage, ServerResponse } from 'node:http';
import { body, data, end, json } from './primitives.ts';
import { slackEvent } from '../slack/events.ts';
import type { SlackService } from '../slack/service.ts';
import {
  SLACK_SIGN_IN_CALLBACK_PATH,
  parseSlackSignInStart,
  SlackSignInError,
  type SlackSignIn,
  type SlackSignInSession,
} from '../slack/sign-in.ts';

export const SLACK_EVENTS_PATH = '/workspaces/hooks/slack';
export async function slackEventsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  service: SlackService,
) {
  if (path !== SLACK_EVENTS_PATH) return false;
  if (req.method !== 'POST') return json(res, 405, { error: 'POST required' });
  if (!service.config) return json(res, 503, { error: 'Slack installation is not configured' });
  let event: ReturnType<typeof slackEvent>;
  try {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json')
      throw new Error('JSON required');
    event = slackEvent(await body(req, 64000), req.headers, service.config);
  } catch {
    return json(res, 400, { error: 'Slack event rejected' });
  }
  if (event && 'challenge' in event) return json(res, 200, { challenge: event.challenge });
  try {
    if (event) await service.receive(event.message);
    return json(res, 200, { ok: true });
  } catch {
    return json(res, 503, { error: 'Slack event could not be retained' });
  }
}
export async function slackSettingsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  service: SlackService,
  scope: SlackSignInSession,
  signIn: SlackSignIn,
  appOrigin: string,
) {
  if (!path.startsWith('/api/slack')) return false;
  if (path === SLACK_SIGN_IN_CALLBACK_PATH) {
    if (req.method !== 'GET') return json(res, 405, { error: 'GET required' });
    // Back to Connections → Slack, or to the onboarding guide that started it, with only a
    // fixed outcome in the URL.
    let location: string;
    try {
      const { returnTo } = await signIn.complete(scope, new URL(req.url || '/', appOrigin).href);
      location = `/?${returnTo === 'onboarding' ? 'onboarding=apps&' : ''}slack=linked`;
    } catch (error) {
      const failure = error instanceof SlackSignInError ? error : undefined;
      location = `/?${failure?.returnTo === 'onboarding' ? 'onboarding=apps&' : ''}slack=failed&slack_failure=${failure?.reason ?? 'failed'}`;
    }
    res.writeHead(303, { Location: location });
    return end(res);
  }
  try {
    if (path === '/api/slack' && req.method === 'GET')
      return json(res, 200, await service.settings(scope));
    if (req.method !== 'POST') return json(res, 405, { error: 'POST required' });
    if (path === '/api/slack/link') return json(res, 201, await service.beginLink(scope));
    if (path === '/api/slack/connect') {
      try {
        const { returnTo } = parseSlackSignInStart(await data(req, 1000));
        return json(res, 201, await signIn.begin(scope, returnTo));
      } catch (error) {
        if (!(error instanceof SlackSignInError)) throw error;
        return json(res, 400, { error: 'Slack sign-in is unavailable', reason: error.reason });
      }
    }
    if (path === '/api/slack/disconnect') {
      await service.repository.unlink(scope);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/slack/settings')
      return json(res, 200, await service.save(scope, await data(req, 16000)));
    return json(res, 404, { error: 'Not found' });
  } catch {
    return json(res, 400, {
      error:
        'Slack settings could not be saved. Check your sign-in, link, bot choices and settings version.',
    });
  }
}
