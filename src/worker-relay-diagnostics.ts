/** Keep enough HTTP evidence to correlate a failed callback with gateway logs.
 * Never log payloads, URLs, arbitrary headers, or upstream response bodies. */
export function logCallbackFailure(
  kind: 'http' | 'invalid_response',
  response: Response,
  sessionId: string,
  operation: string,
  requestBody: string | undefined,
): void {
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const server = response.headers.get('server')?.toLowerCase();
  const renderRequestId = response.headers.get('rndr-id');
  const cloudflareRay = response.headers.get('cf-ray');
  const taskId = /^tasks\/([a-f0-9-]{36})$/.exec(sessionId)?.[1];
  const details = {
    kind,
    httpStatus: response.status,
    ...(taskId ? { taskId } : {}),
    ...(/^[a-z][a-z0-9-]{0,39}$/.test(operation) ? { operation } : {}),
    requestBytes: requestBody === undefined ? 0 : Buffer.byteLength(requestBody),
    responseFormat:
      contentType === 'application/json'
        ? 'json'
        : contentType === 'text/html'
          ? 'html'
          : contentType === 'text/plain'
            ? 'text'
            : contentType
              ? 'other'
              : 'missing',
    server: server === 'cloudflare' || server === 'render' ? server : server ? 'other' : 'missing',
    ...(renderRequestId &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}(?:-[a-f0-9]{4}-[a-f0-9]{12})?$/i.test(renderRequestId)
      ? { renderRequestId }
      : {}),
    ...(cloudflareRay && /^[a-f0-9]{16}-[A-Z]{3}$/i.test(cloudflareRay) ? { cloudflareRay } : {}),
  };
  // Diagnostics must not change callback retry or execution behavior.
  try {
    console.warn('[worker-callback-failure]', JSON.stringify(details));
  } catch {
    // Logging failure cannot replace the original callback failure.
  }
}
