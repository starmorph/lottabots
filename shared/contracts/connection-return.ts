const FAILURE_MESSAGES = {
  expired: 'This sign-in expired or its browser session was lost. Connect the app again.',
  consent_denied: 'Authorization was not completed.',
  oauth_client_rejected:
    'The provider rejected this app’s client credentials. Check the server configuration.',
  oauth_redirect_rejected:
    'The provider rejected the callback address. Check the registered redirect URL.',
  oauth_code_rejected:
    'The provider rejected the authorization code or PKCE verifier. Start a new sign-in.',
  oauth_exchange_refused: 'The provider refused the authorization exchange.',
  unsupported_auth: 'The provider did not return the required user authentication.',
  insufficient_scope: 'The provider did not grant the required permissions.',
  failed: 'The connection could not be completed. Check its status before connecting again.',
};

export function connectionFailureMessage(reason: string | null): string {
  return reason && Object.hasOwn(FAILURE_MESSAGES, reason)
    ? FAILURE_MESSAGES[reason as keyof typeof FAILURE_MESSAGES]
    : FAILURE_MESSAGES.failed;
}

export function connectionFailureReason(code: string): string {
  return Object.hasOwn(FAILURE_MESSAGES, code) ? code : 'failed';
}

/** Only GitHub's installation return may infer a GitHub connection. */
export function connectionReturn(
  params: URLSearchParams,
  connections: ReadonlyArray<{ id: string; definitionId?: string }>,
) {
  if (!params.has('connection') && !params.has('setup_action')) return null;
  const id = params.get('connection_id');
  const candidates = connections.filter((connection) =>
    id
      ? connection.id === id
      : params.has('setup_action') && connection.definitionId === 'github-app',
  );
  return {
    connectionId: candidates.length === 1 ? candidates[0].id : null,
    error:
      params.get('connection') === 'reconnect_required'
        ? connectionFailureMessage(params.get('connection_failure'))
        : null,
  };
}
