import { githubRoute } from './github.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { equal } from '../session.ts';
import type { RouteContext } from './context.ts';
import { body, commandResult, json, stringField } from './primitives.ts';
const bearer = (req: IncomingMessage) => req.headers.authorization?.replace(/^Bearer /, '') || '';

export async function workersRoutes(
  context: Pick<RouteContext, 'lab' | 'store' | 'config' | 'deps' | 'owned' | 'requestData'>,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const { lab, store, config, deps, owned, requestData } = context;
  if (
    config.executionEnabled === false &&
    (path.startsWith('/internal/') || path.startsWith('/bridge/'))
  )
    return json(res, 503, {
      error: 'Bot execution is disabled until provider setup is complete',
      code: 'execution_disabled',
    });
  const driveRead = /^\/internal\/drive-reads\/([a-f0-9-]{36})\/(claim|complete)$/.exec(path);
  if (driveRead && req.method === 'POST') {
    if (!equal(bearer(req), config.bridgeSecret)) return json(res, 401, { error: 'Unauthorized' });
    await deps.assertMembership?.();
    if (driveRead[2] === 'claim')
      return json(res, 200, await lab.driveRequests.claim(driveRead[1]));
    await lab.driveRequests.complete(driveRead[1], await requestData(req, 5500000));
    return json(res, 200, { ok: true });
  }
  if (await githubRoute(lab, req, res, path)) return true;
  const bridge = /^\/bridge\/([a-f0-9-]+)\/(commands|frame|ack)$/.exec(path);
  if (bridge) {
    await deps.assertMembership?.();
    const s = lab.session(bridge[1]);
    if (!equal(bearer(req), s.token)) return json(res, 401, { error: 'Unauthorized' });
    if (s.stopped || Date.now() > s.expiresAt) return json(res, 410, { error: 'Desktop ended' });
    if (bridge[2] === 'commands' && req.method === 'GET') {
      const command = await s.waitNext();
      await deps.assertMembership?.();
      return json(res, 200, { command });
    }
    if (bridge[2] === 'frame' && req.method === 'POST') {
      const frame = await body(req, 1500000);
      if (frame[0] !== 0xff || frame[1] !== 0xd8) throw new Error('JPEG required');
      await deps.assertMembership?.();
      lab.ready(s, frame);
      return json(res, 200, { ok: true });
    }
    if (bridge[2] === 'ack' && req.method === 'POST') {
      const input = await requestData(req);
      s.ack(
        stringField(input.id, 'Command ID'),
        commandResult(input.result === undefined ? {} : input.result),
      );
      return json(res, 200, { ok: true });
    }
  }
  const taskRoute =
    /^\/internal\/tasks\/([a-f0-9-]+)\/(claim|context|event|action|tool|computer|workspace|agent-workspace|skill-start|skill-start-v2|skill-input|skill-finish|skill-result-v1|skill-result-v2|coding-authorize|finish|recovery|recovery-v2|recovery-v3|usage-v2)$/.exec(
      path,
    );
  if (taskRoute) {
    if (!equal(bearer(req), config.bridgeSecret)) return json(res, 401, { error: 'Unauthorized' });
    await deps.assertMembership?.();
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    const input = await requestData(
        req,
        ['skill-finish', 'skill-result-v1'].includes(taskRoute[2])
          ? 36_000_000
          : ['recovery', 'recovery-v2'].includes(taskRoute[2])
            ? 16_100_000
            : undefined,
      ),
      taskId = taskRoute[1];
    if (taskRoute[2] === 'agent-workspace')
      return json(res, 200, await lab.requestWorkspace(taskId, input, false, true));
    if (taskRoute[2] === 'recovery-v3')
      return json(res, 200, await lab.taskRecoveryPayload(taskId, input));
    if (taskRoute[2] === 'recovery-v2')
      return json(res, 200, await lab.taskRecovery(taskId, input, { deliveryVersion: 2 }));
    if (taskRoute[2] === 'usage-v2') {
      if (input.kind !== 'usage') throw new Error('Usage receipt required');
      return json(res, 200, await lab.taskEvent(taskId, input));
    }
    if (taskRoute[2] === 'skill-result-v1' && input.uncertain !== undefined)
      throw new Error('Result acknowledgement cannot report uncertain execution');
    const methods = {
      claim: 'claimRun',
      context: 'taskContext',
      event: 'taskEvent',
      action: 'taskAction',
      tool: 'taskTool',
      computer: 'requestComputer',
      workspace: 'requestWorkspace',
      'skill-start': 'skillStart',
      'skill-start-v2': 'skillStartReference',
      'skill-input': 'skillInput',
      'skill-finish': 'skillFinish',
      'skill-result-v1': 'skillFinish',
      'skill-result-v2': 'skillResult',
      'coding-authorize': 'codingAuthorize',
      finish: 'finishRun',
      recovery: 'taskRecovery',
    } as const;
    return json(res, 200, await lab[methods[taskRoute[2] as keyof typeof methods]](taskId, input));
  }
  const internal =
    /^\/internal\/([a-f0-9-]+)(?:\/(claim|sandbox|workspace-ready|workspace-files|event|stopped))?$/.exec(
      path,
    );
  if (internal) {
    if (!equal(bearer(req), config.bridgeSecret)) return json(res, 401, { error: 'Unauthorized' });
    await deps.assertMembership?.();
    const s = lab.session(internal[1]),
      op = internal[2];
    if (op === 'workspace-files' && req.method === 'GET')
      return json(res, 200, await owned(() => lab.workspaceFiles(s)));
    if (!op && req.method === 'GET') return json(res, 200, await lab.context(s));
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    const input = await requestData(req);
    if (op === 'workspace-ready') {
      await lab.atomic(async () => {
        if (s.stopped || !s.sandboxId)
          throw new Error('Sandbox ended or allocation is unconfirmed');
        await lab.authorizeWorkspaceStart(s);
        s.workspaceReady = true;
        if (!s.computerRequested) s.status = 'idle';
        await store.saveDesktop(s);
        if (s.activeTaskId) {
          const task = await lab.authorizeTask(s, s.activeTaskId, s.epoch);
          if (task.agentWorkspace?.sessionId === s.id)
            await store.saveTask({
              ...task,
              agentWorkspace: { ...task.agentWorkspace, ready: true },
            });
        }
      });
      return json(res, 200, { ok: true });
    }
    if (op === 'claim') {
      return json(
        res,
        200,
        await lab.claim(s, {
          kind: input.kind,
          executionId: input.executionId,
          projectDriveVersion: input.projectDriveVersion,
        }),
      );
    }
    if (op === 'sandbox') {
      if (typeof input.sandboxId !== 'string' || !/^sbx-[a-z0-9]+$/.test(input.sandboxId))
        throw new Error('Invalid sandbox ID');
      if (s.sandboxId && s.sandboxId !== input.sandboxId)
        throw new Error('Desktop already has a different sandbox');
      if (!s.sandboxId && !s.stopped)
        try {
          await lab.authorizeWorkspaceStart(s);
        } catch {
          s.stop();
        }
      s.sandboxId = input.sandboxId;
      await store.saveDesktop(s);
      if (s.stopped) {
        s.status = 'interrupted';
        await lab.stop(s, false);
      }
      return json(res, 200, { stopped: s.stopped });
    }
    if (op === 'event') {
      await lab.atomic(async () => {
        if (input.taskId) throw new Error('Use the task execution route');
        s.event(stringField(input.kind, 'Event kind'), input.text);
      });
      return json(res, 200, { ok: true });
    }
    if (op === 'stopped') {
      // Only touch this session. A late old worker cannot stop a newer desktop.
      await lab.atomic(async () => {
        if (lab.desktop(s.botId)?.id === s.id && s.agentBusy)
          await lab.pause(s.botId, 'Desktop ended while the task was running.');
        s.stop();
        s.cleanupConfirmed = !input.error && (!!s.sandboxId || input.createAttempted === false);
        s.status = input.error ? 'cleanup-needed' : 'stopped';
        await store.saveDesktop(s);
      });
      return json(res, 200, { ok: true });
    }
  }

  return false;
}
