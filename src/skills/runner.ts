import { PROJECT_DRIVE_MOUNT } from '../project-drives/sandbox.ts';
import type { SandboxesClient } from '@renderinc/sdk';
import type { SkillPayload, WorkspaceFile } from '../recovery/protocol.ts';
import type { Skill } from './catalog.ts';
import { record, isRecord } from '../../shared/contracts/validation.ts';
// Provider calls stay in the trusted Workflow process. Guests receive files only.
import { readFile } from 'node:fs/promises';
const quote = (value: string) => `'${String(value).replaceAll("'", "'\\''")}'`;
export class SkillExecutionError extends Error {
  code: string;
  stage: string;
  declare exitCode?: number;
  declare httpStatus?: number;
  constructor(
    stage: string,
    { exitCode, httpStatus }: { exitCode?: number; httpStatus?: unknown } = {},
  ) {
    super(`Skill execution could not be confirmed during ${stage}; it was not retried.`);
    this.name = 'SkillExecutionError';
    this.code = 'skill_execution_uncertain';
    this.stage = stage;
    if (Number.isInteger(exitCode)) this.exitCode = exitCode;
    if (
      typeof httpStatus === 'number' &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 100 &&
      httpStatus <= 599
    )
      this.httpStatus = httpStatus;
  }
}
export async function executeSkill({
  sandboxes,
  payload,
  callId,
}: {
  sandboxes: SandboxesClient;
  payload: SkillPayload;
  callId: string;
}): Promise<Record<string, unknown>> {
  if (!/^[a-zA-Z0-9_-]{1,150}$/.test(callId)) throw new Error('Invalid skill call ID');
  const prefix = `/tmp/bot-skill-${callId}`,
    input = `${prefix}.json`,
    output = `${prefix}-result.json`;
  let stage = 'input upload',
    exit;
  try {
    await sandboxes.upload(
      payload.sandboxId,
      '/opt/output-capture.ts',
      await readFile(new URL('../../workspace/output-capture.ts', import.meta.url)),
    );
    await sandboxes.upload(
      payload.sandboxId,
      '/opt/bot-git.ts',
      await readFile(new URL('../../workspace/git.ts', import.meta.url)),
    );
    await sandboxes.upload(
      payload.sandboxId,
      '/opt/bot-workspace.mjs',
      await readFile(new URL('../../workspace/skills.mjs', import.meta.url)),
    );
    // Never interpolate source URLs or arbitrary skill commands into a host shell.
    await sandboxes.upload(
      payload.sandboxId,
      input,
      JSON.stringify({
        operation: { name: payload.operation.name, args: payload.operation.args },
        skills: payload.skills,
        ...(payload.git ? { git: payload.git } : {}),
        attachments: payload.attachments,
        ...(payload.files !== undefined ? { files: payload.files } : {}),
      }),
    );
    const command = `chmod 644 /opt/output-capture.ts /opt/bot-git.ts /opt/bot-workspace.mjs && chown bot:bot ${quote(input)} && (result=0; runuser -u bot -- env -i HOME=/home/bot PATH=/opt/bot-node/bin:/usr/bin:/bin timeout -k 5 210 /opt/bot-node/bin/node /opt/bot-workspace.mjs run ${quote(input)} ${quote(output)} || result=$?; pkill -KILL -u bot || true; exit "$result")`;
    stage = 'command dispatch';
    const stream = await sandboxes.exec(payload.sandboxId, command);
    stage = 'command stream';
    for await (const event of stream) if (event.type === 'exit') exit = event.exit_code;
    stage = 'command exit';
    if (exit !== 0) throw new SkillExecutionError(stage, { exitCode: exit });
    stage = 'result download';
    const file = await sandboxes.download(
      payload.sandboxId,
      output,
      undefined,
      AbortSignal.timeout(30_000),
    );
    stage = 'result validation';
    if (file.data.length > 36_000_000) throw new Error('Skill result exceeds limit');
    const result: unknown = JSON.parse(file.data.toString('utf8'));
    if (!isRecord(result)) throw new Error('Invalid skill result');
    return result;
  } catch (error) {
    // SDK causes, guest output and request URLs may contain sensitive data.
    // Keep only a bounded stage and numeric status; never retain the cause.
    if (error instanceof SkillExecutionError) throw error;
    throw new SkillExecutionError(stage, { exitCode: exit, httpStatus: record(error).statusCode });
  }
}
export async function prepareWorkspace(
  sandboxes: SandboxesClient,
  sandboxId: string,
  skills: Skill[],
  files?: WorkspaceFile[],
  projectDrive = false,
  projectDriveBotId?: string,
) {
  if (projectDrive)
    await sandboxes.upload(
      sandboxId,
      '/opt/bot-project-drive.ts',
      await readFile(new URL('../../workspace/project-drive.ts', import.meta.url)),
    );
  await sandboxes.upload(
    sandboxId,
    '/opt/render-cli.ts',
    await readFile(new URL('../../desktop/image/render-cli.ts', import.meta.url)),
  );
  await sandboxes.upload(
    sandboxId,
    '/opt/output-capture.ts',
    await readFile(new URL('../../workspace/output-capture.ts', import.meta.url)),
  );
  await sandboxes.upload(
    sandboxId,
    '/opt/bot-workspace.mjs',
    await readFile(new URL('../../workspace/skills.mjs', import.meta.url)),
  );
  await sandboxes.upload(
    sandboxId,
    '/tmp/bot-workspace-bootstrap.sh',
    await readFile(new URL('../../workspace/bootstrap.sh', import.meta.url)),
  );
  await sandboxes.upload(
    sandboxId,
    '/tmp/bot-workspace-init.json',
    JSON.stringify({ skills, ...(files !== undefined ? { files } : {}) }),
  );
  let exit;
  const stream = await sandboxes.exec(
    sandboxId,
    `chmod 644 /opt/output-capture.ts && timeout -k 10 240 bash /tmp/bot-workspace-bootstrap.sh${projectDrive ? ` ${PROJECT_DRIVE_MOUNT}` : ''}${projectDrive && projectDriveBotId !== undefined ? ` ${quote(projectDriveBotId)}` : ''}`,
  );
  for await (const event of stream) if (event.type === 'exit') exit = event.exit_code;
  if (exit !== 0) throw new Error('Bot sandbox initialization did not confirm completion');
}
