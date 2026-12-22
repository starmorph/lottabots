import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { SlackSignInFailure } from '../../shared/contracts/slack.ts';
import { readJson } from '../connections/http.ts';
import type { SlackConfig } from './config.ts';
import { SlackLinkConflict, type SlackRepository } from './repository.ts';

export const SLACK_SIGN_IN_CALLBACK_PATH = '/api/slack/oauth/callback';
const ISSUER = 'https://slack.com';
const FLOW_TTL_MS = 10 * 60_000;
const MAX_PENDING = 1000;

/** A failure the browser may see: a fixed reason, never Slack's body or a token. */
export class SlackSignInError extends Error {
  readonly reason: SlackSignInFailure;
  /** Where the callback sends the browser, once the flow is known. */
  returnTo?: SlackSignInReturn;
  constructor(reason: SlackSignInFailure) {
    super(`Slack sign-in failed: ${reason}`);
    this.reason = reason;
  }
}
/** Connections → Slack by default; the onboarding guide asks to come back to itself. */
export type SlackSignInReturn = 'connections' | 'onboarding';
export function parseSlackSignInStart(value: unknown): { returnTo: SlackSignInReturn } {
  if (value === undefined) return { returnTo: 'connections' };
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'returnTo'))
    throw new SlackSignInError('failed');
  if (value.returnTo === undefined || value.returnTo === 'connections')
    return { returnTo: 'connections' };
  if (value.returnTo === 'onboarding') return { returnTo: 'onboarding' };
  throw new SlackSignInError('failed');
}

type PendingSignIn = {
  sessionId: string;
  workspaceId: string;
  userId: string;
  authorizationVersion: number;
  nonce: string;
  returnTo: SlackSignInReturn;
  expiresAt: number;
};
export type SlackSignInSession = Authorization & { id: string };

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const opaque = () => randomBytes(32).toString('base64url');

/**
 * Links a Bot Hub account to the Slack identity that Slack itself confirms (Sign in with
 * Slack, OpenID Connect). Each flow is bound to the session that started it, so a callback
 * can only complete in that same signed-in browser and cannot link someone else's account.
 */
export class SlackSignIn {
  readonly #repository: SlackRepository;
  readonly #config: SlackConfig | undefined;
  readonly #redirectUri: string;
  readonly #fetch: typeof fetch;
  readonly #keys: JWTVerifyGetKey;
  readonly #now: () => number;
  readonly #pending = new Map<string, PendingSignIn>();
  constructor(
    repository: SlackRepository,
    config: SlackConfig | undefined,
    appOrigin: string,
    {
      fetchImpl = fetch,
      keys,
      now = Date.now,
    }: { fetchImpl?: typeof fetch; keys?: JWTVerifyGetKey; now?: () => number } = {},
  ) {
    this.#repository = repository;
    this.#config = config;
    this.#redirectUri = new URL(SLACK_SIGN_IN_CALLBACK_PATH, appOrigin).href;
    this.#fetch = fetchImpl;
    this.#keys = keys ?? createRemoteJWKSet(new URL('https://slack.com/openid/connect/keys'));
    this.#now = now;
  }

  get available() {
    return !!this.#config?.signIn;
  }

  async begin(
    session: SlackSignInSession,
    returnTo: SlackSignInReturn = 'connections',
  ): Promise<{ authorizationUrl: string }> {
    const config = this.#config;
    if (!config?.signIn) throw new SlackSignInError('unavailable');
    if (await this.#repository.account(session)) throw new SlackSignInError('already_linked');
    this.#prune();
    if (this.#pending.size >= MAX_PENDING) throw new SlackSignInError('unavailable');
    const state = opaque(),
      nonce = opaque();
    this.#pending.set(digest(state), {
      sessionId: session.id,
      workspaceId: session.workspaceId,
      userId: session.userId,
      authorizationVersion: session.authorizationVersion,
      nonce,
      returnTo,
      expiresAt: this.#now() + FLOW_TTL_MS,
    });
    const url = new URL('https://slack.com/openid/connect/authorize');
    url.search = new URLSearchParams({
      response_type: 'code',
      scope: 'openid',
      client_id: config.signIn.clientId,
      redirect_uri: this.#redirectUri,
      state,
      nonce,
      // Skips Slack's workspace picker and consent when already signed in to this workspace.
      team: config.teamId,
    }).toString();
    return { authorizationUrl: url.href };
  }

  /** Completes a callback for this exact session. The state is consumed on every outcome.
   * A refusal for a known flow carries that flow's return target. */
  async complete(
    session: SlackSignInSession,
    callbackUrl: string,
  ): Promise<{ returnTo: SlackSignInReturn }> {
    const config = this.#config;
    if (!config?.signIn) throw new SlackSignInError('unavailable');
    const callback = new URL(callbackUrl);
    for (const key of ['state', 'code', 'error'])
      if (callback.searchParams.getAll(key).length > 1) throw new SlackSignInError('expired');
    const state = callback.searchParams.get('state') ?? '';
    const key = digest(state),
      flow = this.#pending.get(key);
    this.#pending.delete(key);
    if (
      !state ||
      !flow ||
      flow.expiresAt <= this.#now() ||
      flow.sessionId !== session.id ||
      flow.workspaceId !== session.workspaceId ||
      flow.userId !== session.userId ||
      flow.authorizationVersion !== session.authorizationVersion
    )
      throw new SlackSignInError('expired');
    try {
      await this.#link(session, config.teamId, config.signIn, callback, flow.nonce);
    } catch (error) {
      if (error instanceof SlackSignInError) error.returnTo = flow.returnTo;
      throw error;
    }
    return { returnTo: flow.returnTo };
  }

  async #link(
    session: SlackSignInSession,
    teamId: string,
    signIn: NonNullable<SlackConfig['signIn']>,
    callback: URL,
    nonce: string,
  ) {
    if (callback.searchParams.has('error')) throw new SlackSignInError('denied');
    const code = callback.searchParams.get('code');
    // oxlint-disable-next-line no-control-regex -- Authorization codes must reject control bytes.
    if (!code || code.length > 4096 || /[\x00-\x20\x7f]/.test(code))
      throw new SlackSignInError('failed');
    const identity = await this.#exchange(signIn, code, nonce);
    if (identity.teamId !== teamId) throw new SlackSignInError('wrong_workspace');
    try {
      await this.#repository.linkAccount(session, identity.teamId, identity.userId);
    } catch (error) {
      if (error instanceof SlackLinkConflict) throw new SlackSignInError(error.kind);
      throw error;
    }
  }

  async #exchange(
    signIn: NonNullable<SlackConfig['signIn']>,
    code: string,
    nonce: string,
  ): Promise<{ teamId: string; userId: string }> {
    let idToken: string;
    try {
      const response = await this.#fetch('https://slack.com/api/openid.connect.token', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: signIn.clientId,
          client_secret: signIn.clientSecret,
          code,
          redirect_uri: this.#redirectUri,
        }),
      });
      if (!response.ok) throw new Error('Slack token request failed');
      const result: unknown = await readJson(response, { maxBytes: 64_000 });
      if (!isRecord(result) || result.ok !== true || typeof result.id_token !== 'string') {
        const reason =
          isRecord(result) &&
          typeof result.error === 'string' &&
          /^[a-z_]{1,64}$/.test(result.error)
            ? result.error
            : 'unknown';
        console.warn(`Slack sign-in token exchange rejected: ${reason}`);
        throw new Error('Slack token exchange rejected');
      }
      idToken = result.id_token;
    } catch {
      throw new SlackSignInError('failed');
    }
    try {
      const { payload } = await jwtVerify(idToken, this.#keys, {
        issuer: ISSUER,
        audience: signIn.clientId,
        currentDate: new Date(this.#now()),
        maxTokenAge: '10m',
      });
      const teamId = payload['https://slack.com/team_id'],
        userId = payload['https://slack.com/user_id'];
      if (
        payload.nonce !== nonce ||
        typeof teamId !== 'string' ||
        !/^T[A-Z0-9]{1,30}$/.test(teamId) ||
        typeof userId !== 'string' ||
        !/^[UW][A-Z0-9]{1,30}$/.test(userId)
      )
        throw new Error('Slack identity claims are invalid');
      return { teamId, userId };
    } catch {
      console.warn('Slack sign-in ID token rejected');
      throw new SlackSignInError('failed');
    }
  }

  #prune() {
    const now = this.#now();
    for (const [key, flow] of this.#pending) if (flow.expiresAt <= now) this.#pending.delete(key);
  }
}
