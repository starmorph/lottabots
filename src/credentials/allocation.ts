import type { SandboxesClient } from '@renderinc/sdk';
import { isRecord } from '../../shared/contracts/validation.ts';
import { groupId, ownerId, fail } from './validation.ts';
import { CredentialClient } from './client.ts';
/** Called only in the trusted worker with relay-owned allocation metadata. */
export async function resolveCredentialAllocation(
  sandboxes: SandboxesClient,
  value: unknown,
  workspaceId = process.env.RENDER_WORKSPACE_ID,
) {
  if (!isRecord(value) || value.source !== 'base' || typeof value.groupName !== 'string')
    fail('invalid_allocation', 'Invalid bot sandbox allocation.');
  const id = groupId(value.groupId);
  if (ownerId(value.ownerId) !== ownerId(workspaceId))
    fail('group_ownership', 'Worker and bot Render workspaces differ.');
  const group = await sandboxes.getGroup(id);
  if (
    group.id !== id ||
    group.ownerId !== workspaceId ||
    group.name !== value.groupName ||
    group.isDefault !== false
  )
    fail('group_ownership', 'Sandbox group does not match this bot’s allocation.');
  return {
    create: { sandboxGroupId: id },
    receipt: { mode: 'base', sandboxGroupId: id, isolated: true },
  };
}

/** Resolve defaults explicitly so a credential-bearing group is never inherited. */
export async function assertUncredentialedGroup(
  sandboxes: SandboxesClient,
  configuredId?: string,
  workspaceId = process.env.RENDER_WORKSPACE_ID,
  credentials?: Pick<CredentialClient, 'assertEmptyGroup'>,
) {
  let group;
  if (configuredId) group = await sandboxes.getGroup(configuredId);
  else {
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const groups = await sandboxes.listGroups({ cursor, limit: 100 });
      group = groups.find((entry) => entry.sandboxGroup.isDefault)?.sandboxGroup;
      if (group || groups.length < 100) break;
      cursor = groups.at(-1)?.cursor;
      if (!cursor || page === 99)
        fail('invalid_response', 'Cannot resolve the default sandbox group safely.');
    }
  }
  if (!group)
    fail('group_required', 'An explicit sandbox group or a verified default group is required.');
  if (configuredId && group.id !== configuredId)
    fail('group_ownership', 'Sandbox group lookup returned another group.');
  if (group.name.startsWith('render-bot-'))
    fail('group_ownership', 'A bot credential group cannot be used as a shared sandbox source.');
  if (group.ownerId !== ownerId(workspaceId))
    fail('group_ownership', 'Sandbox group belongs to another Render workspace.');
  const id = groupId(group.id);
  // Check on every allocation, not just credential setup. Lookup failures fail closed.
  await (credentials ?? new CredentialClient({ workspaceId })).assertEmptyGroup(id);
  return id;
}
