/** Detect a browser tab still acting on a previous sign-in. Authentication and
 * current membership always come from the server, never from this header. */
export function sessionHeader(userId: string, workspaceId: string, authorizationVersion: number) {
  return encodeURIComponent(JSON.stringify([userId, workspaceId, authorizationVersion]));
}

export const OKTA_SIGN_IN_PATH = '/oauth2/sign_out?rd=%2F';
