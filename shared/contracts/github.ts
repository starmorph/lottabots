import { isRecord } from './validation.ts';

export const GITHUB_REPOSITORY_LIMIT = 1000;

export type GitAccess = 'none' | 'read' | 'write';
export type GitHubRepository = {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  canPush: boolean;
};
export type GitHubSelection = {
  repositories: GitHubRepository[];
  selectedIds: number[];
  installUrl: string;
};
export type GitHubGrant = { repositoryIds: number[]; gitAccess: GitAccess };
export type GitBridgeConfig = {
  baseUrl: string;
  token: string;
  repositories: { connectionId: string; id: number; fullName: string }[];
};
export function repositoryIds(value: unknown): number[] {
  if (
    !Array.isArray(value) ||
    value.length > GITHUB_REPOSITORY_LIMIT ||
    value.some((id: unknown) => typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)
  )
    throw new Error(`Select up to ${GITHUB_REPOSITORY_LIMIT} valid repositories`);
  return [...new Set(value as number[])].sort((a, b) => a - b);
}
export function githubGrant(value: unknown): GitHubGrant {
  if (
    !isRecord(value) ||
    (value.gitAccess !== 'none' && value.gitAccess !== 'read' && value.gitAccess !== 'write')
  )
    throw new Error('Choose Git access');
  return {
    repositoryIds: repositoryIds(value.repositoryIds),
    gitAccess: value.gitAccess,
  };
}
export function githubRepository(value: unknown): GitHubRepository {
  if (
    !isRecord(value) ||
    typeof value.id !== 'number' ||
    !Number.isSafeInteger(value.id) ||
    value.id <= 0 ||
    typeof value.full_name !== 'string' ||
    !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(value.full_name) ||
    value.full_name.split('/').some((p) => p === '.' || p === '..') ||
    typeof value.private !== 'boolean' ||
    typeof value.default_branch !== 'string' ||
    !isRecord(value.permissions) ||
    value.permissions.pull !== true
  )
    throw new Error('GitHub did not confirm repository access');
  return {
    id: value.id,
    fullName: value.full_name,
    private: value.private,
    defaultBranch: value.default_branch,
    canPush: value.permissions.push === true,
  };
}

export type GitGrantSnapshot = {
  connectionId: string;
  version: number;
  connectionVersion: number;
  authorizationGeneration: number;
  repositoryIds: number[];
};

export type GitHubAccessPolicy = GitHubGrant & { tools: string[]; allowWrites: boolean };
export type GitHubAccessUpdate = GitHubAccessPolicy & {
  kind: 'shared' | 'custom';
  botIds: string[];
  expectedVersion: number;
};
export function githubAccessPolicy(value: unknown): GitHubAccessPolicy {
  if (
    !isRecord(value) ||
    !Array.isArray(value.tools) ||
    value.tools.length > 200 ||
    value.tools.some((tool: unknown) => typeof tool !== 'string' || !tool || tool.length > 128) ||
    typeof value.allowWrites !== 'boolean'
  )
    throw new Error('Invalid GitHub access policy');
  const grant = githubGrant(value);
  return { ...grant, tools: [...new Set(value.tools as string[])], allowWrites: value.allowWrites };
}
export function githubAccessUpdate(value: unknown): GitHubAccessUpdate {
  if (
    !isRecord(value) ||
    (value.kind !== 'shared' && value.kind !== 'custom') ||
    !Number.isSafeInteger(value.expectedVersion) ||
    typeof value.expectedVersion !== 'number' ||
    value.expectedVersion < 1 ||
    !Array.isArray(value.botIds) ||
    value.botIds.length > 100 ||
    value.botIds.some((id: unknown) => typeof id !== 'string' || !id || id.length > 150) ||
    (value.kind === 'custom' && value.botIds.length !== 1)
  )
    throw new Error('Invalid GitHub access update');
  return {
    ...githubAccessPolicy(value),
    kind: value.kind,
    botIds: [...new Set(value.botIds as string[])],
    expectedVersion: value.expectedVersion,
  };
}
