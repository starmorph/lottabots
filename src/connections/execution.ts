import { GitHubClient } from '../github/client.ts';
import { NotionClient } from './notion.ts';
import { createHash } from 'node:crypto';
import { record } from '../../shared/contracts/validation.ts';
import { connectorImages } from './content.ts';
import { ConnectionError } from './http.ts';
import { TOOL_DEADLINE_MS } from './limits.ts';
import { logConnectorCall, type ConnectorCallLog } from './call-log.ts';
import { requestScope } from './request-scope.ts';
import type { ConnectionRepository } from './repository.ts';
import { canonical, fail, redactedResult } from './tool-results.ts';
import type {
  ConnectionContext,
  ConnectionRecord,
  ConnectorClient,
  ConnectorSession,
} from './types.ts';
export type ExecuteOptions = ConnectionContext & {
  taskId: string;
  callId: string;
  botId: string;
  connectionId: string;
  toolName: string;
  args: unknown;
  authorize: () => Promise<unknown>;
  dispatch?: <T>(fn: () => Promise<T>) => Promise<T>;
};
type ExecutionPorts = {
  repository: ConnectionRepository;
  context: (value: ConnectionContext) => void;
  live: (id: string) => ConnectorSession | undefined;
  assert: (id: string, session: ConnectorSession) => void;
  client: (connection: ConnectionRecord, session: ConnectorSession) => Promise<ConnectorClient>;
  redact: (value: unknown, extra?: (string | undefined)[]) => unknown;
  /** Defaults to TOOL_DEADLINE_MS; tests shorten it. */
  deadlineMs?: number;
  /** True for clients whose every request goes through the tracked fetch. */
  tracksRequests?: (client: ConnectorClient) => boolean;
};
export async function executeConnector(
  ports: ExecutionPorts,
  {
    taskId,
    callId,
    botId,
    connectionId,
    toolName,
    args,
    authorize,
    dispatch,
    userId,
    workspaceId,
  }: ExecuteOptions,
) {
  ports.context({ userId, workspaceId });
  if (typeof authorize !== 'function') fail('unauthorized', 'Task authorization is required.');
  await authorize();
  const c = await ports.repository.connection(connectionId),
    s = ports.live(connectionId);
  if (c.botId && c.botId !== botId) fail('forbidden', 'This agent plugin belongs to another bot.');
  if (!s?.checked) fail('reconnect_required', 'Reconnect this service before running its tools.');
  const tool = s.tools?.find((t) => t.name === toolName),
    grant = (await ports.repository.grants(connectionId)).find((g) => g.botId === botId);
  if (!tool || !grant?.tools.includes(toolName) || (tool.effect !== 'read' && !grant.allowWrites))
    fail('forbidden', 'This bot is not allowed to use that connector tool.');
  if (JSON.stringify(args ?? {}).length > 100_000 || !(await tool.validateInput(args ?? {})))
    fail('invalid_arguments', 'Connector tool arguments do not match its schema.');
  const assertRepository = async () => {
    if (c.definitionId !== 'github-app') return;
    const id = record(args).repositoryId;
    const latest = await ports.repository.connection(connectionId);
    if (
      typeof id !== 'number' ||
      latest.version !== c.version ||
      !latest.repositoryIds?.includes(id) ||
      !grant.repositoryIds?.includes(id)
    )
      fail('forbidden', 'This repository is not granted to the bot.');
  };
  await assertRepository();
  const inputHash = createHash('sha256')
    .update(canonical({ connectionId, toolName, args: args ?? {} }))
    .digest('hex');
  const receipt = await ports.repository.reserveOperation({
    taskId,
    callId,
    connectionId,
    inputHash,
  });
  if (!receipt.fresh) {
    if (receipt.inputHash !== inputHash || receipt.connectionId !== connectionId)
      fail('conflict', 'This tool call ID was already used with different arguments.');
    if (receipt.state === 'completed') {
      const replay = async () => {
        await authorize();
        const current = (await ports.repository.grants(connectionId)).find(
          (g) => g.botId === botId,
        );
        await authorize();
        ports.assert(connectionId, s);
        if (!current || current.version !== grant.version)
          fail('forbidden', 'Connector access changed before reading the result.');
        return receipt.result;
      };
      // The production fence serializes membership/grant changes while a
      // stored result is read, just as it does for a fresh request initiation.
      return dispatch ? await dispatch(replay) : await replay();
    }
    fail('outcome_unknown', 'This connector call may already have run. It will not be repeated.');
  }
  let sent = false;
  // The error from the connector call itself, as opposed to this service's own
  // authorization fences, which still stop the task when they fail after sending.
  let remoteFailure: unknown;
  // The web service owns the deadline because only it knows whether the request
  // left. Expiry before sending is certain; after sending, the outcome is unknown.
  const deadlineMs = ports.deadlineMs ?? TOOL_DEADLINE_MS;
  let expired = false;
  let expire: (reason: unknown) => void = () => {};
  const deadline = new Promise<never>((_, reject) => {
    expire = reject;
  });
  deadline.catch(() => {});
  const begun = performance.now();
  const steps: ConnectorCallLog['steps'] = {};
  const mark = (step: keyof ConnectorCallLog['steps']) => {
    steps[step] = Math.round(performance.now() - begun);
  };
  // For clients that send only through the tracked fetch, the call is sent when
  // a request actually starts; failures inside the client before that are certain.
  const scope = requestScope(() => {
    sent = true;
    mark('sent');
  });
  const timer = setTimeout(() => {
    expired = true;
    scope.close();
    expire(new DeadlineExceeded());
  }, deadlineMs);
  const bounded = <T>(work: Promise<T>) => Promise.race([work, deadline]);
  const report = (outcome: ConnectorCallLog['outcome'], code?: string) =>
    logConnectorCall({
      taskId,
      callId,
      connectionId,
      definitionId: c.definitionId,
      toolName,
      outcome,
      ...(code === undefined ? {} : { code }),
      steps,
      totalMs: Math.round(performance.now() - begun),
    });
  try {
    await authorize();
    ports.assert(connectionId, s);
    const current = (await ports.repository.grants(connectionId)).find((g) => g.botId === botId);
    if (!current || current.version !== grant.version)
      fail('forbidden', 'Connector access changed before execution.');
    const client = await bounded(ports.client(c, s));
    const tracked = ports.tracksRequests?.(client) === true;
    mark('clientReady');
    const send = async () => {
      const latest = (await ports.repository.grants(connectionId)).find((g) => g.botId === botId);
      ports.assert(connectionId, s);
      if (!latest || latest.version !== grant.version)
        fail('forbidden', 'Connector access changed before dispatch.');
      await assertRepository();
      if (expired) throw new DeadlineExceeded();
      if (!tracked) {
        // An untracked adapter may do network I/O any way it likes, so calling it
        // counts as sending.
        sent = true;
        mark('sent');
      }
      const adapterDispatch = <T>(fn: () => Promise<T>) => {
        const guarded = async () => {
          await authorize();
          ports.assert(connectionId, s);
          await assertRepository();
          const latest = (await ports.repository.grants(connectionId)).find(
            (g) => g.botId === botId,
          );
          if (!latest || latest.version !== grant.version)
            fail('forbidden', 'Connector access changed before write.');
          return fn();
        };
        return dispatch ? dispatch(guarded) : guarded();
      };
      const pending = scope.run(() =>
        client instanceof GitHubClient || client instanceof NotionClient
          ? client.callTool(toolName, args ?? {}, adapterDispatch)
          : client.callTool(toolName, args ?? {}),
      );
      pending.catch(() => {});
      return { pending };
    };
    // Production dispatch holds a short application transaction through the
    // final task/grant fence and request initiation, never through network I/O.
    const started = await bounded(dispatch ? dispatch(send) : authorize().then(() => send()));
    let raw: ReturnType<typeof record>;
    try {
      raw = record(await bounded(started.pending));
    } catch (error) {
      remoteFailure = error;
      throw error;
    }
    clearTimeout(timer);
    scope.close();
    mark('responded');
    await assertRepository();
    ports.assert(connectionId, s);
    await authorize();
    const after = (await ports.repository.grants(connectionId)).find((g) => g.botId === botId);
    if (!after || after.version !== grant.version)
      fail('forbidden', 'Connector access changed during execution. The outcome needs review.');
    if (!raw || !Array.isArray(raw.content) || JSON.stringify(raw).length > 1_000_000)
      fail('invalid_result', 'Connector returned an invalid result.');
    if (tool.validateOutput && !raw.isError && !(await tool.validateOutput(raw.structuredContent)))
      fail('invalid_result', 'Connector output did not match its schema.');
    const result = redactedResult(
      ports.redact(
        {
          isError: !!raw.isError,
          content: raw.content
            .map(record)
            .filter((b) => b.type === 'text')
            .map((b) => ({ type: 'text', text: String(b.text).slice(0, 60_000) })),
          ...(raw.structuredContent ? { structuredContent: raw.structuredContent } : {}),
        },
        [s.token],
      ),
    );
    const images = await connectorImages(raw.content);
    if (!result.content.length)
      result.content = [
        {
          type: 'text',
          text: images.length
            ? 'Image result attached.'
            : 'This connector returned content that this adapter does not expose yet.',
        },
      ];
    if (images.length)
      result.modelContent = [{ type: 'text', text: JSON.stringify(result) }, ...images];
    if (JSON.stringify(result).length > 1_000_000)
      fail('invalid_result', 'The normalized connector result is too large.');
    // Image normalization awaits a native decoder. Recheck authorization and
    // grants before storing/releasing the result just as after the MCP call.
    ports.assert(connectionId, s);
    await authorize();
    const finalGrant = (await ports.repository.grants(connectionId)).find((g) => g.botId === botId);
    if (!finalGrant || finalGrant.version !== grant.version)
      fail('forbidden', 'Connector access changed while preparing the result.');
    await authorize();
    ports.assert(connectionId, s);
    await ports.repository.finishOperation(taskId, callId, 'completed', result);
    report('completed');
    return result;
  } catch (error) {
    clearTimeout(timer);
    // Settle before any await: a request can no longer start, so "not sent" stays true.
    scope.close();
    const answered =
      sent && error === remoteFailure ? definiteFailure(error, tool.effect) : undefined;
    report(
      !sent ? 'not_sent' : answered ? 'failed' : 'unconfirmed',
      error instanceof DeadlineExceeded
        ? 'deadline'
        : error instanceof ConnectionError
          ? error.code
          : undefined,
    );
    await ports.repository.finishOperation(taskId, callId, 'unknown', null);
    const seconds = Math.round(deadlineMs / 1000);
    if (!sent && error instanceof DeadlineExceeded)
      fail('timeout', `The connector could not start within ${seconds} seconds. Nothing was sent.`);
    if (!sent && error instanceof ConnectionError) throw error;
    if (answered === 'rejected' && error instanceof ConnectionError) throw error;
    if (answered === 'read' && error instanceof ConnectionError) fail('read_failed', error.message);
    // Name the tool and the actual reason. ConnectionError messages are this
    // service's own text and never echo provider content.
    const reason =
      error instanceof DeadlineExceeded
        ? `It did not respond within ${seconds} seconds.`
        : error instanceof ConnectionError
          ? error.message
          : 'The request failed after it was sent.';
    fail(
      'outcome_unknown',
      `${toolName} could not be confirmed: ${reason} It was not retried. Review the service before requesting more work.`,
    );
  }
}

/** A sent call's failure is definite only when the service answered: any error
 * answer to a read changed nothing, and a client error rejects a write. A lost
 * reply or timeout stays unconfirmed, even for reads, so it is never retried. */
function definiteFailure(error: unknown, effect: string): 'read' | 'rejected' | undefined {
  const status = error instanceof ConnectionError ? error.httpStatus : undefined;
  if (status === undefined) return undefined;
  if (effect === 'read') return 'read';
  return status >= 400 && status < 500 ? 'rejected' : undefined;
}

class DeadlineExceeded extends Error {
  constructor() {
    super('Connector deadline exceeded');
    this.name = 'DeadlineExceeded';
  }
}
