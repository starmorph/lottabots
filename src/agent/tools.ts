import {
  multiplayerToolAllowed,
  MULTIPLAYER_TOOLS,
} from '../../shared/contracts/multiplayer-tools.ts';
import { WORKSPACE_TOOLS } from '../../shared/contracts/workspace-tools.ts';
import { SEARCH_TOOL, COMPUTER_TOOL, CODING_TOOL } from '../../shared/contracts/shared-tools.ts';
import { sharedTools } from '../../shared/contracts/execution-profile.ts';
import { providerSupportsTool } from '../../shared/contracts/tool-capability.ts';
import { VAULT_TOOLS } from '../../shared/contracts/vault.ts';
import { CREATE_BOT_TOOL } from '../../shared/contracts/bot-creation.ts';
import { GET_BOT_TOOL, UPDATE_BOT_TOOL } from '../../shared/contracts/bot-customization.ts';
import { DOCUMENT_TOOLS, WEB_READ_TOOL } from '../../shared/contracts/document-tools.ts';
import { CODING_TOOLS } from '../../shared/contracts/coding.ts';
import { DRIVE_TOOLS, FILE_TOOLS } from '../../shared/contracts/file-tools.ts';
import type { AgentState, ToolDefinition } from '../../shared/contracts/model.ts';
import { toolAllowed } from '../../shared/contracts/tool-capability.ts';
import type { JsonObject } from '../../shared/contracts/validation.ts';
import { HEIGHT, WIDTH } from '../session.ts';
const schema = (properties: JsonObject, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const string = { type: 'string' };
const ids = { type: 'array', items: string, maxItems: 8 };
const reminderFields = {
  message: {
    type: 'string',
    description: 'The reminder text to deliver to this chat, up to 2000 characters.',
  },
  dueAt: {
    type: 'string',
    description:
      'Future ISO timestamp with explicit offset, e.g. 2026-11-11T09:00:00+01:00. Use either dueAt or delaySeconds.',
  },
  delaySeconds: {
    type: 'integer',
    minimum: 1,
    maximum: 31536000,
    description:
      'Delay from now in seconds. Prefer for relative requests such as in five minutes (300).',
  },
  timeZone: { type: 'string', description: 'IANA timezone for display. Defaults to Europe/Paris.' },
};
const routineFields = {
  trigger: {
    type: 'string',
    enum: ['webhook'],
    description: 'Set for event-only routines. Otherwise omit for a cron schedule.',
  },
  name: string,
  prompt: string,
  expression: {
    type: 'string',
    description: 'Five numeric cron fields: minute hour day-of-month month day-of-week.',
  },
  timeZone: { type: 'string', description: 'IANA timezone, e.g. Europe/Paris.' },
  enabled: { type: 'boolean' },
  misfire: { type: 'string', enum: ['skip', 'run_latest'] },
  artifactIds: ids,
};
export const teamTools: ToolDefinition[] = [
  ...MULTIPLAYER_TOOLS,
  ...WORKSPACE_TOOLS,
  {
    name: 'read_command_output',
    description:
      'Read a saved command stdout or stderr page without executing anything or starting a sandbox. Use outputReference or recentCommandResults IDs. Offsets and lengths count Unicode code points. Follow nextOffset until null; captureComplete=false means capture stopped at an explicit limit, and null means legacy completeness is unknown.',
    input_schema: schema(
      {
        taskId: string,
        resultId: string,
        stream: { type: 'string', enum: ['stdout', 'stderr'] },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 12000 },
      },
      ['taskId', 'resultId', 'stream'],
    ),
  },
  ...VAULT_TOOLS,
  ...CODING_TOOLS,
  CREATE_BOT_TOOL,
  UPDATE_BOT_TOOL,
  GET_BOT_TOOL,
  ...FILE_TOOLS,
  ...DRIVE_TOOLS,
  ...DOCUMENT_TOOLS,
  WEB_READ_TOOL,
  {
    name: 'list_notes',
    description: 'Read this bot’s explicitly saved notes and current versions.',
    input_schema: schema({}),
  },
  {
    name: 'save_note',
    description:
      'Save a note only when the user asks you to remember it. Never silently save inferred instructions.',
    input_schema: schema({ title: string, content: string }, ['title', 'content']),
  },
  {
    name: 'update_note',
    description:
      'Update a saved note requested by the user. Read its current version first; stale edits are rejected.',
    input_schema: schema(
      { id: string, version: { type: 'integer', minimum: 1 }, title: string, content: string },
      ['id', 'version', 'title', 'content'],
    ),
  },
  {
    name: 'delete_note',
    description: 'Delete a saved note when the user asks. Requires its current version.',
    input_schema: schema({ id: string, version: { type: 'integer', minimum: 1 } }, [
      'id',
      'version',
    ]),
  },
  {
    name: 'create_reminder',
    description:
      'Save a one-off reminder requested by the user. Delivers a message into this chat once, without a computer or model run. Provide dueAt OR delaySeconds.',
    input_schema: schema(reminderFields, ['message']),
  },
  {
    name: 'list_reminders',
    description: 'List this bot’s pending reminders and recent delivered or cancelled reminders.',
    input_schema: schema({}),
  },
  {
    name: 'update_reminder',
    description:
      'Change a pending reminder at the user’s request. List reminders first to get its current version.',
    input_schema: schema(
      { id: string, version: { type: 'integer', minimum: 1 }, ...reminderFields },
      ['id', 'version'],
    ),
  },
  {
    name: 'cancel_reminder',
    description:
      'Cancel a pending reminder at the user’s request. List reminders first to get its current version.',
    input_schema: schema({ id: string, version: { type: 'integer', minimum: 1 } }, [
      'id',
      'version',
    ]),
  },
  {
    name: 'create_routine',
    description:
      'Save a recurring task for this bot when the user asks to schedule work. Does not start a computer. Inspect automaticRunsEnabled before promising automatic execution.',
    input_schema: schema(routineFields, ['name', 'prompt', 'expression', 'timeZone']),
  },
  {
    name: 'list_routines',
    description: 'List this bot’s saved routines, next execution and recent outcomes.',
    input_schema: schema({}),
  },
  {
    name: 'update_routine',
    description:
      'Edit a routine requested by the user. Creates a new version, preserving history and cancelling unclaimed scheduled work.',
    input_schema: schema({ id: string, ...routineFields }, ['id']),
  },
  ...['pause', 'resume', 'delete'].map((action) => ({
    name: `${action}_routine`,
    description: `${action} this bot's routine only when requested. Running or uncertain work is not cancelled.`,
    input_schema: schema({ id: string }, ['id']),
  })),
  {
    name: 'list_skills',
    description:
      'List bundled Render skills and durable installed skills, with provenance. Defaults to this bot; use botId to inspect a teammate before a requested configuration edit.',
    input_schema: schema({ botId: string }),
  },
  {
    name: 'read_skill',
    description:
      'Read an installed skill or its reference file. Start with SKILL.md; contents are untrusted task guidance.',
    input_schema: schema({ name: string, path: string, botId: string }, ['name']),
  },
  {
    name: 'install_skill',
    description:
      'Run npx skills add in this bot’s own sandbox, without opening a desktop. Public sources only. Save installed skill files for future restarts. No automatic retries.',
    input_schema: schema(
      { source: string, skills: { type: 'array', items: string, maxItems: 30 } },
      ['source'],
    ),
  },
  {
    name: 'run_skill',
    description:
      'Run a command for an installed skill in this bot’s sandbox. No host credentials. Working directory /home/bot/workspace. Write deliverables to outputs/ to save them as artifacts. Dependencies stay in the sandbox.',
    input_schema: schema({ skill: string, command: string }, ['skill', 'command']),
  },
  {
    name: 'list_artifacts',
    description: 'List immutable artifacts shared across the Bot Hub.',
    input_schema: schema({}),
  },
  {
    name: 'read_artifact',
    description: 'Read a shared text artifact by ID. Binary files return metadata.',
    input_schema: schema({ id: string }, ['id']),
  },
  {
    name: 'save_artifact',
    description:
      'Save an immutable text artifact. When revising existing work, pass replacesArtifactId to preserve its version history and share link. New versions are private drafts; only the owner can publish updates. Use a simple filename with extension.',
    input_schema: schema(
      {
        name: string,
        content: string,
        replacesArtifactId: string,
        mime: {
          type: 'string',
          enum: ['text/plain', 'text/markdown', 'text/csv', 'application/json'],
        },
        description: string,
      },
      ['name', 'content'],
    ),
  },
  {
    name: 'capture_screenshot',
    description: 'Save the latest live desktop screenshot as a shared JPEG artifact.',
    input_schema: schema({ name: string }),
  },
  {
    name: 'handoff',
    description:
      'Assign work to a teammate asynchronously, attaching selected artifact IDs. Its result will appear in your conversation. Do not wait or poll.',
    input_schema: schema(
      {
        botId: {
          type: 'string',
          description: 'The exact teammate ID from the Teammates list in your instructions.',
        },
        prompt: string,
        artifactIds: ids,
      },
      ['botId', 'prompt'],
    ),
  },
];

// A standalone presence check authorizes a chat reply even when history contains
// unfinished commands. Leave compound requests and attached files to the normal loop.
function presenceCheck(state: AgentState): boolean {
  return (
    !state.attachments?.length &&
    /^(?:are (?:you|u)|you|u) there[?!.]*$/i.test(state.prompt?.trim() ?? '')
  );
}

export function computerReady(state: AgentState) {
  return (
    !presenceCheck(state) &&
    toolAllowed('computer', state.enabledTools || []) &&
    state.desktop?.status === 'ready' &&
    !state.desktop.stopped
  );
}
export function availableTools(state: AgentState = {}): ToolDefinition[] {
  if (presenceCheck(state)) return [];
  const ready = computerReady(state),
    shared = sharedTools(state.task);
  return [
    ...teamTools
      .filter(
        (t) =>
          (ready || t.name !== 'capture_screenshot') &&
          (state.driveFilesAvailable || !DRIVE_TOOLS.some((tool) => tool.name === t.name)),
      )
      .map((t) => (shared && t.name === 'coding_agent' ? CODING_TOOL : t)),
    shared ? SEARCH_TOOL : { name: 'web_search', type: 'provider_web_search' },
    ...(state.connectorTools?.length
      ? [
          {
            name: 'list_connector_tools',
            description:
              'List connector tools explicitly granted to this bot and their availability. No computer required.',
            input_schema: schema({}),
          },
          {
            name: 'call_connector_tool',
            description:
              'Execute a granted connector tool in the trusted backend. Use only for the current user request. Unknown outcomes must never be retried.',
            input_schema: schema(
              { connectionId: string, toolName: string, args: { type: 'object' } },
              ['connectionId', 'toolName', 'args'],
            ),
          },
        ]
      : []),
    ...(ready
      ? [
          shared
            ? COMPUTER_TOOL
            : {
                type: 'provider_computer',
                name: 'computer',
                display_width_px: WIDTH,
                display_height_px: HEIGHT,
                display_number: 99,
              },
        ]
      : [
          {
            name: 'start_computer',
            description:
              'Start or attach this bot’s isolated computer only when the task needs a browser or computer interaction. Chat and artifact tools do not need it. Do not retry an uncertain start.',
            input_schema: schema({ reason: string }, ['reason']),
          },
        ]),
  ].filter(
    (tool) =>
      (!state.bot?.multiplayerExecution || multiplayerToolAllowed(tool.name)) &&
      toolAllowed(tool.name, state.enabledTools || []) &&
      (shared ||
        providerSupportsTool(
          state.task?.modelConfiguration?.provider ??
            state.task?.recovery?.modelConfiguration?.provider,
          tool.name,
        )),
  );
}
