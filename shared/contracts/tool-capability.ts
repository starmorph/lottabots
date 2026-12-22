import { MULTIPLAYER_TOOL_NAMES } from './multiplayer-tools.ts';
import { WORKSPACE_TOOL_NAMES } from './workspace-tools.ts';
import { sharedTools } from './execution-profile.ts';
import { record, isInteger } from './validation.ts';
export type CoreToolId =
  | 'documents'
  | 'web_read'
  | 'files'
  | 'web_search'
  | 'computer'
  | 'skills_install'
  | 'skills_run'
  | 'coding'
  | 'handoff';
export type ToolPolicy = {
  version: 1;
  catalogVersion: 1;
  botRevision: number;
  enabledTools: CoreToolId[];
};
import { DRIVE_TOOLS, FILE_TOOL_NAMES } from './file-tools.ts';
export const CORE_TOOL_CATALOG: readonly {
  id: CoreToolId;
  label: string;
  description: string;
  tools: readonly string[];
}[] = Object.freeze(
  (
    [
      {
        id: 'files',
        label: 'Working files',
        description:
          'Read, search and edit private working files. Find, read, create and edit files on an assigned drive.',
        tools: [...FILE_TOOL_NAMES, ...DRIVE_TOOLS.map((tool) => tool.name)],
      },
      {
        id: 'documents',
        label: 'Documents',
        description: 'Read and create Word, Excel and PowerPoint files with content previews.',
        tools: ['read_document', 'create_document'],
      },
      {
        id: 'web_read',
        label: 'Read web pages',
        description: 'Read public page text and links without starting a computer.',
        tools: ['read_webpage'],
      },
      {
        id: 'web_search',
        label: 'Web search',
        description: 'Search the web through the model provider without starting a computer.',
        tools: ['web_search'],
      },
      {
        id: 'computer',
        label: 'Computer',
        description: 'Browse and interact with this bot’s desktop.',
        tools: ['start_computer', 'computer', 'capture_screenshot'],
      },
      {
        id: 'skills_install',
        label: 'Install skills',
        description: 'Install requested skills in this bot’s sandbox.',
        tools: ['install_skill'],
      },
      {
        id: 'skills_run',
        label: 'Run commands',
        description:
          'Run shell and skill commands in this bot’s sandbox, including Git, dependencies and tests. Commands can access the network and browser.',
        tools: ['run_skill', 'run_command'],
      },
      {
        id: 'coding',
        label: 'Coding agents',
        description:
          'Run Codex CLI or Claude Code in this bot’s sandbox using the configured provider’s workload identity. Agents can edit files and execute commands.',
        tools: ['coding_agent'],
      },
      {
        id: 'handoff',
        label: 'Hand off work',
        description: 'Ask another bot in this Bot Hub to help.',
        tools: ['handoff'],
      },
    ] satisfies { id: CoreToolId; label: string; description: string; tools: readonly string[] }[]
  ).map((entry) => Object.freeze({ ...entry, tools: Object.freeze(entry.tools) })),
);
export const CORE_TOOL_IDS = Object.freeze(CORE_TOOL_CATALOG.map((tool) => tool.id));
// Frozen migration grant. Adding a catalog entry must never grant it to old bots.
export const LEGACY_CORE_TOOLS = Object.freeze([
  'computer',
  'handoff',
  'skills_install',
  'skills_run',
] as const);
const foundational = new Set([
  ...MULTIPLAYER_TOOL_NAMES,
  ...WORKSPACE_TOOL_NAMES,
  'read_command_output',
  'request_secret',
  'list_secrets',
  'manage_secret',
  'create_bot',
  'update_bot',
  'get_bot',
  'list_artifacts',
  'read_artifact',
  'save_artifact',
  'list_skills',
  'read_skill',
  'list_notes',
  'save_note',
  'update_note',
  'delete_note',
  'create_reminder',
  'list_reminders',
  'update_reminder',
  'cancel_reminder',
  'create_routine',
  'list_routines',
  'update_routine',
  'pause_routine',
  'resume_routine',
  'delete_routine',
  'list_connector_tools',
  'call_connector_tool',
]);
export function normalizeEnabledTools(input: unknown): CoreToolId[];
export function normalizeEnabledTools(
  input: unknown,
  availableToolIds: readonly string[],
): string[];
export function normalizeEnabledTools(
  input: unknown,
  availableToolIds: readonly string[] = CORE_TOOL_IDS,
) {
  if (!Array.isArray(availableToolIds) || availableToolIds.some((id) => typeof id !== 'string'))
    throw new Error('A trusted tool catalog is required');
  if (
    !Array.isArray(input) ||
    input.length > 32 ||
    input.some((id) => typeof id !== 'string' || !availableToolIds.includes(id))
  )
    throw new Error('Select only available tools (up to 32)');
  return [...new Set(input as string[])].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}
export function toolCapability(name: string) {
  return CORE_TOOL_CATALOG.find((entry) => entry.tools.includes(name))?.id;
}
// Native provider integrations are not interchangeable with function tools.
export function providerSupportsCapability(provider: unknown, capability: CoreToolId) {
  return (
    !['openrouter', 'gemini'].includes(String(provider)) ||
    !['computer', 'coding', 'web_search'].includes(capability)
  );
}
export function providerSupportsTool(provider: unknown, name: string) {
  const capability = toolCapability(name);
  return !capability || providerSupportsCapability(provider, capability);
}
export function toolAllowed(name: string, enabledTools: readonly string[] = []) {
  const capability = toolCapability(name);
  return capability ? enabledTools.includes(capability) : foundational.has(name);
}
export function snapshotToolPolicy(input: unknown): ToolPolicy {
  const bot = record(input);
  if (
    bot.toolPolicyVersion !== 1 ||
    !isInteger(bot.toolPolicyRevision) ||
    bot.toolPolicyRevision < 1
  )
    throw new Error('Bot tool permissions require migration');
  return {
    version: 1,
    catalogVersion: 1,
    botRevision: bot.toolPolicyRevision,
    enabledTools: normalizeEnabledTools(bot.enabledTools),
  };
}
export function effectiveToolPolicy(task: unknown, bot: unknown) {
  const current = snapshotToolPolicy(bot),
    saved = record(record(task).toolPolicy);
  if (
    saved?.version !== 1 ||
    saved.catalogVersion !== 1 ||
    !isInteger(saved.botRevision) ||
    saved.botRevision < 1 ||
    saved.botRevision > current.botRevision
  )
    throw Object.assign(new Error('Task tool permissions are unavailable. Send a new message.'), {
      code: 'tool_policy_missing',
    });
  const enabled = normalizeEnabledTools(saved.enabledTools);
  if (enabled.some((id) => !current.enabledTools.includes(id)))
    throw Object.assign(
      new Error('Tool access changed during this task. Send a new message to continue.'),
      { code: 'tool_access_revoked' },
    );
  const value = record(task);
  const model = record(value.modelConfiguration ?? record(value.recovery).modelConfiguration);
  return enabled.filter(
    (id) =>
      current.enabledTools.includes(id) &&
      (sharedTools(task) || providerSupportsCapability(model.provider, id)),
  );
}
export function assertToolAllowed(task: unknown, bot: unknown, name: string) {
  if (!toolAllowed(name, effectiveToolPolicy(task, bot)))
    throw Object.assign(new Error('This tool is not enabled for this task.'), {
      code: 'tool_not_enabled',
    });
}
