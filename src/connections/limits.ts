/** Upper bound for one outbound connector request, including its response body. */
export const CONNECTOR_REQUEST_TIMEOUT_MS = 30_000;

/** Upper bound for one connector tool call on the web service, from client setup
 * (token refresh, MCP session) through the response. The web service enforces it
 * and reports whether the request was sent. */
export const TOOL_DEADLINE_MS = 90_000;

/** How much longer the worker waits than the web service's deadline, so it only
 * gives up on its own when the web service itself stops responding. */
export const TOOL_RELAY_MARGIN_MS = 15_000;
