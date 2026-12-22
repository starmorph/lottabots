import { createHmac } from 'node:crypto';
import type { SkillOperationRecord } from '../../shared/contracts/skill-operation.ts';
import type { Session } from '../session.ts';
export const GIT_ROUTE =
  /^\/bridge\/([a-f0-9-]+)\/git\/([a-f0-9-]+)\/([a-zA-Z0-9_-]{1,150})\/([a-f0-9-]+)\/([1-9][0-9]*)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;
export function gitCapability(
  session: Pick<Session, 'token' | 'id' | 'epoch'>,
  op: SkillOperationRecord,
) {
  return createHmac('sha256', session.token)
    .update(
      JSON.stringify([
        'git-v1',
        session.id,
        session.epoch,
        op.taskId,
        op.callId,
        op.attemptId,
        op.executionId,
        op.gitGrants?.map((g) => [
          g.connectionId,
          g.version,
          g.connectionVersion,
          g.authorizationGeneration,
          g.repositoryIds,
        ]),
      ]),
    )
    .digest('base64url');
}
