import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Lab } from '../lab.ts';
import { GIT_ROUTE, gitCapability } from '../github/capability.ts';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { GitTransferLimitError, withGitDownload } from '../github/transfer.ts';
import { equal } from '../session.ts';
import { body, json } from './primitives.ts';

/** Smart HTTP only. No general GitHub proxy, credentials, redirects or automatic retries. */
export async function githubRoute(
  lab: Lab,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const route = GIT_ROUTE.exec(path);
  if (!route) return false;
  const [, sessionId, taskId, callId, connectionId, rawId, endpoint] = route;
  const s = lab.session(sessionId),
    connections = lab.connections;
  const op = await lab.store.skillOperation(taskId, callId);
  if (
    !connections ||
    !op ||
    !equal(req.headers.authorization?.replace(/^Bearer /, '') || '', gitCapability(s, op))
  )
    return json(res, 401, { error: 'Unauthorized' });
  const snapshot = op.gitGrants?.find((g) => g.connectionId === connectionId),
    repositoryId = Number(rawId);
  if (!snapshot || !Number.isSafeInteger(repositoryId))
    return json(res, 403, { error: 'Repository not granted' });
  const authorize = () =>
    lab.atomic(async () => {
      const current = await lab.store.skillOperation(taskId, callId);
      if (
        !current ||
        current.status !== 'running' ||
        current.sessionId !== s.id ||
        current.attemptId !== op.attemptId ||
        current.executionId !== op.executionId ||
        s.skillBusy?.taskId !== taskId ||
        s.skillBusy.callId !== callId ||
        !equal(gitCapability(s, current), gitCapability(s, op))
      )
        throw new Error('Git operation ended');
      const task = await lab.authorizeRun(taskId, {
        attemptId: op.attemptId,
        executionId: op.executionId,
      });
      await lab.authorizeTask(s, taskId, task.desktopEpoch);
      await lab.requireTool(task, op.name);
      return task;
    });
  const query = new URL(req.url || '/', 'http://localhost').searchParams;
  const service = endpoint === 'info/refs' ? query.get('service') : endpoint;
  if (
    (service !== 'git-upload-pack' && service !== 'git-receive-pack') ||
    (endpoint === 'info/refs' ? req.method !== 'GET' : req.method !== 'POST') ||
    req.headers['content-encoding']
  )
    return json(res, 400, { error: 'Unsupported Git request' });
  if (req.method === 'POST' && req.headers['content-type'] !== `application/x-${service}-request`)
    return json(res, 415, { error: 'Unsupported Git content type' });
  const context = { ...lab.config.tenantScope, authorize };
  const write = service === 'git-receive-pack' && req.method === 'POST';
  let dispatched = false,
    receiptId: string | undefined;
  try {
    const task = await authorize();
    await connections.assertGitGrant(
      task.botId,
      snapshot,
      repositoryId,
      service === 'git-receive-pack',
      context,
    );
    const bytes = req.method === 'POST' ? await body(req, 64_000_000) : undefined;
    const hash = createHash('sha256')
      .update(`${connectionId}:${repositoryId}:`)
      .update(bytes ?? '')
      .digest('hex');
    const response = await connections.githubGit(
      task.botId,
      snapshot,
      repositoryId,
      service,
      bytes,
      typeof req.headers['git-protocol'] === 'string' ? req.headers['git-protocol'] : undefined,
      context,
      (fn) =>
        lab.atomic(async () => {
          await authorize();
          if (write) {
            receiptId = `git-${hash}`;
            const receipt = await connections.repository.reserveOperation({
              taskId,
              callId: receiptId,
              connectionId,
              inputHash: hash,
            });
            if (!receipt.fresh)
              throw new Error(
                'This push was already dispatched. Inspect GitHub before requesting another push.',
              );
          }
          dispatched = true;
          return fn();
        }),
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('GitHub rejected the Git transfer');
    }
    const expected =
      endpoint === 'info/refs'
        ? `application/x-${service}-advertisement`
        : `application/x-${service}-result`;
    if (response.headers.get('content-type')?.split(';')[0] !== expected) {
      await response.body?.cancel();
      throw new Error('Invalid Git response');
    }
    await withGitDownload(response, async (path, size) => {
      await authorize();
      await connections.assertGitGrant(
        task.botId,
        snapshot,
        repositoryId,
        service === 'git-receive-pack',
        context,
      );
      res.writeHead(200, {
        'Content-Type': expected,
        'Cache-Control': 'no-store',
        'Content-Length': size,
      });
      await pipeline(createReadStream(path), res);
    });
    if (receiptId)
      await connections.repository.finishOperation(taskId, receiptId, 'completed', null);
    return true;
  } catch (error) {
    if (write && dispatched) {
      if (receiptId)
        await connections.repository.finishOperation(taskId, receiptId, 'unknown', null);
      // A stale guest must never interrupt a replacement task.
      const active = await authorize().then(
        () => true,
        () => false,
      );
      if (active) {
        await lab.stop(s, false);
        await lab.atomic(async () => {
          const task = await lab.store.task(taskId);
          if (
            task.status === 'running' &&
            task.attemptId === op.attemptId &&
            task.executionId === op.executionId
          )
            await lab.pause(
              s.botId,
              'Git push outcome needs review. Check GitHub before requesting another push; it was not retried.',
            );
        });
      }
    }
    if (!res.headersSent && !write && error instanceof GitTransferLimitError)
      return json(res, 413, { error: error.message });
    if (!res.headersSent)
      return json(res, 403, {
        error:
          write && dispatched
            ? 'Git push outcome needs review; it was not retried.'
            : 'Git access unavailable. Reconnect or check repository grants.',
      });
    res.destroy();
    return true;
  }
}
