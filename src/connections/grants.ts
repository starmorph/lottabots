import {
  githubGrant,
  repositoryIds,
  type GitHubAccessUpdate,
  type GitHubGrant,
} from '../../shared/contracts/github.ts';
import type { ConnectionRepository } from './repository.ts';
import type { ConnectionRecord } from './types.ts';
import { fail } from './tool-results.ts';

export type GrantInput = {
  botId: string;
  tools: string[];
  allowWrites?: boolean;
} & Partial<GitHubGrant>;

function checkTools(connection: ConnectionRecord, tools: string[], allowWrites: boolean) {
  const available = new Map(connection.tools?.map((tool) => [tool.name, tool.effect]));
  if (!Array.isArray(tools) || tools.some((name) => !available.has(name)))
    fail('invalid_grant', 'Choose available tools discovered on this connection.');
  if (allowWrites !== true && tools.some((name) => available.get(name) !== 'read'))
    fail('invalid_grant', 'Write tools require explicit write access.');
}

/** Applied to individual grants, shared subscribers and templates without subscribers. */
export function checkedGrant(
  connection: ConnectionRecord,
  { tools, allowWrites = false, ...input }: Omit<GrantInput, 'botId'>,
) {
  checkTools(connection, tools, allowWrites);
  const selection =
    connection.definitionId === 'github-app'
      ? githubGrant({
          repositoryIds: input.repositoryIds ?? [],
          gitAccess: input.gitAccess ?? 'none',
        })
      : undefined;
  if (selection?.gitAccess === 'write' && allowWrites !== true)
    fail('invalid_grant', 'Write access requires explicit confirmation.');
  if (selection?.repositoryIds.some((repo) => !connection.repositoryIds?.includes(repo)))
    fail('invalid_grant', 'Select repositories connected to this Bot Hub.');
  return { tools, allowWrites, ...selection };
}

export type GithubChange = GitHubAccessUpdate | { kind: 'selection'; repositoryIds: number[] };
export function checkVersion(connection: ConnectionRecord, version: number) {
  if (connection.version !== version)
    fail('stale_access', 'GitHub access changed. Refresh and review before saving.');
}

/** A selection alone can narrow existing grants, never expand them. Only an explicit
 * policy update can add repositories to a bot or the shared template. */
export async function applyGithubAccess(
  repository: ConnectionRepository,
  original: ConnectionRecord,
  update: GithubChange,
  authorize: () => Promise<void>,
) {
  return repository.store.transaction(async () => {
    await authorize();
    const { id } = original;
    const current = await repository.connection(id);
    checkVersion(current, original.version);
    const previous = current.repositoryIds ?? [];
    const selected =
      update.kind === 'selection'
        ? update.repositoryIds
        : repositoryIds([...new Set([...previous, ...update.repositoryIds])]);
    const retained = new Set(previous.filter((repo) => selected.includes(repo)));
    const retain = (ids: number[]) => ids.filter((repo) => retained.has(repo));
    let shared = current.githubSharedAccess;
    if (shared) shared = { ...shared, repositoryIds: retain(shared.repositoryIds) };
    if (update.kind !== 'selection') {
      if (
        current.botId &&
        (update.kind === 'shared' || update.botIds.some((bot) => bot !== current.botId))
      )
        fail('forbidden', 'This agent plugin belongs to one bot.');
      if ((update.gitAccess !== 'none' || update.tools.length) && !update.repositoryIds.length)
        fail('invalid_grant', 'Select at least one repository.');
      const grant = checkedGrant({ ...current, repositoryIds: selected }, update);
      if (update.kind === 'shared')
        shared = { ...grant, repositoryIds: update.repositoryIds, gitAccess: update.gitAccess };
      for (const botId of update.botIds)
        await repository.grant(id, botId, { ...grant, githubAccessSource: update.kind });
    }
    for (const grant of await repository.grants(id)) {
      if (update.kind !== 'selection' && update.botIds.includes(grant.botId)) continue;
      const detached = update.kind === 'shared' && grant.githubAccessSource === 'shared';
      const ids = retain(grant.repositoryIds ?? []);
      if (detached || ids.length !== (grant.repositoryIds ?? []).length)
        await repository.grant(
          id,
          grant.botId,
          detached
            ? {
                tools: [],
                allowWrites: false,
                repositoryIds: [],
                gitAccess: 'none',
                githubAccessSource: 'custom',
              }
            : {
                tools: grant.tools,
                allowWrites: grant.allowWrites,
                repositoryIds: ids,
                gitAccess: grant.gitAccess ?? 'none',
                ...(grant.githubAccessSource
                  ? { githubAccessSource: grant.githubAccessSource }
                  : {}),
              },
        );
    }
    const latest = await repository.connection(id);
    await repository.saveConnection({
      ...latest,
      repositoryIds: selected,
      ...(shared ? { githubSharedAccess: shared } : {}),
      version: latest.version + 1,
    });
    await authorize();
    return { ok: true };
  });
}
