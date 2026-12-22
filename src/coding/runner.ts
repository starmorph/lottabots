import { sharedCodingGateway } from './shared-gateway.ts';
import type { UsageReport } from '../../shared/contracts/model.ts';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { SandboxesClient } from '@renderinc/sdk';
import type { StreamClient } from '../sandbox-agent/stream-client.ts';
import type { SkillPayload } from '../recovery/protocol.ts';
import { codingInput } from '../../shared/contracts/coding.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import { SkillExecutionError } from '../skills/runner.ts';
import { codingModelGateway, modelRequest } from './model-gateway.ts';

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
/** Keep the OIDC exchange on the Workflow. A private SDK exec stream carries
 * requests; bounded response files carry only API output back to the guest.
 * There is no public proxy, shared credential, or token to persist in a snapshot.
 */
export async function executeCodingAgent({
  sandboxes,
  payload,
  callId,
  authorize,
  gateway: suppliedGateway,
  onUsage,
}: {
  sandboxes: StreamClient & Pick<SandboxesClient, 'download'>;
  payload: SkillPayload;
  callId: string;
  authorize: () => Promise<unknown>;
  gateway?: ReturnType<typeof codingModelGateway>;
  onUsage?: (usage: UsageReport, turn: number) => Promise<unknown>;
}): Promise<Record<string, unknown>> {
  if (!/^[a-zA-Z0-9_-]{1,150}$/.test(callId)) throw new Error('Invalid coding call ID');
  const args = codingInput(payload.operation.args);
  if (args.agent === 'builtin' && (!payload.modelConfiguration || !onUsage))
    throw new Error('Shared coding requires a task profile and usage accounting');
  const gateway =
    suppliedGateway ??
    (args.agent === 'builtin'
      ? sharedCodingGateway({
          selection: payload.modelConfiguration!,
          prompt: args.prompt,
          authorize,
          onUsage: onUsage!,
        })
      : codingModelGateway({
          agent: args.agent,
          authorize,
          selection: payload.modelConfiguration,
        }));
  const exchangeDirectory = `/tmp/bot-coding-${randomUUID()}`;
  const input = `${exchangeDirectory}-input.json`,
    output = `${exchangeDirectory}-result.json`;
  let stage = 'input upload';
  try {
    await authorize();
    await sandboxes.upload(
      payload.sandboxId,
      '/opt/output-capture.ts',
      await readFile(new URL('../../workspace/output-capture.ts', import.meta.url)),
    );
    await sandboxes.upload(
      payload.sandboxId,
      '/opt/shared-coding.ts',
      await readFile(new URL('../../workspace/shared-coding.ts', import.meta.url)),
    );
    await sandboxes.upload(
      payload.sandboxId,
      '/opt/bot-coding-agent.ts',
      await readFile(new URL('../../workspace/coding-agent.ts', import.meta.url)),
    );
    await sandboxes.upload(
      payload.sandboxId,
      '/opt/bot-git.ts',
      await readFile(new URL('../../workspace/git.ts', import.meta.url)),
    );
    // Refresh the small guest adapter as well for already-running bot sandboxes.
    await sandboxes.upload(
      payload.sandboxId,
      '/opt/bot-workspace.mjs',
      await readFile(new URL('../../workspace/skills.mjs', import.meta.url)),
    );
    await sandboxes.upload(
      payload.sandboxId,
      input,
      JSON.stringify({
        operation: {
          name: 'coding_agent',
          args: { ...args, model: gateway.model, exchangeDirectory },
        },
        skills: payload.skills,
        ...(payload.git ? { git: payload.git } : {}),
        attachments: payload.attachments,
        ...(payload.files === undefined ? {} : { files: payload.files }),
      }),
    );
    await authorize();
    stage = 'command dispatch';
    const command = `mkdir -m 755 ${quote(exchangeDirectory)} && chmod 644 /opt/shared-coding.ts /opt/output-capture.ts /opt/bot-git.ts /opt/bot-coding-agent.ts /opt/bot-workspace.mjs && chown bot:bot ${quote(input)} && (result=0; runuser -u bot -- env -i HOME=/home/bot PATH=/opt/bot-node/bin:/usr/bin:/bin timeout -k 5 710 /opt/bot-node/bin/node /opt/bot-workspace.mjs run ${quote(input)} ${quote(output)} || result=$?; pkill -KILL -u bot || true; rm -rf ${quote(exchangeDirectory)}; exit "$result")`;
    const stream = await sandboxes.exec(
      payload.sandboxId,
      command,
      undefined,
      AbortSignal.timeout(730_000),
    );
    let buffer = '',
      exit: number | undefined,
      requests = 0;
    const seen = new Set<number>();
    stage = 'command stream';
    for await (const event of stream) {
      if (event.type === 'exit') {
        exit = event.exit_code;
        continue;
      }
      if (event.stream !== 'stdout') continue;
      buffer += event.data;
      if (Buffer.byteLength(buffer) > 8_100_000)
        throw new Error('Coding bridge frame exceeds limit');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const request = modelRequest(JSON.parse(line));
        if (seen.has(request.id) || ++requests > 100)
          throw new Error('Coding bridge request repeated');
        seen.add(request.id);
        await authorize();
        const reply = await gateway.request(request);
        await authorize();
        const responsePath = `${exchangeDirectory}/${request.id}.json`;
        await sandboxes.upload(payload.sandboxId, responsePath, JSON.stringify(reply));
        // SDK uploads use 0600. Read access is granted only after upload completes,
        // so the guest never reads a partially written model response.
        const permissions = await sandboxes.exec(
          payload.sandboxId,
          `chmod 644 ${quote(responsePath)}`,
        );
        let permissionExit;
        for await (const event of permissions)
          if (event.type === 'exit') permissionExit = event.exit_code;
        if (permissionExit !== 0) throw new Error('Coding response delivery was not confirmed');
      }
    }
    stage = 'command exit';
    if (exit !== 0 || buffer.trim()) throw new Error('Coding command did not confirm completion');
    stage = 'result download';
    await authorize();
    const file = await sandboxes.download(
      payload.sandboxId,
      output,
      undefined,
      AbortSignal.timeout(30_000),
    );
    stage = 'result validation';
    if (file.data.length > 36_000_000) throw new Error('Coding result exceeds limit');
    const result: unknown = JSON.parse(file.data.toString('utf8'));
    if (!isRecord(result)) throw new Error('Invalid coding result');
    return result;
  } catch {
    // Worker handling stops the sandbox and fences the uncertain operation.
    // Neither guest frames nor provider response bodies belong in error traces.
    throw new SkillExecutionError(stage);
  }
}
