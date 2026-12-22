import { FILE_TOOL_NAMES } from './file-tools.ts';

// An allowlist is intentional: new foundational tools must not silently gain
// access to an owner's personal workspace through a shared conversation.
const conversationTools = new Set([
  ...FILE_TOOL_NAMES,
  'read_document',
  'create_document',
  'read_webpage',
  'web_search',
  'start_computer',
  'computer',
  'capture_screenshot',
  'install_skill',
  'run_skill',
  'run_command',
  'coding_agent',
  'read_command_output',
  'list_artifacts',
  'read_artifact',
  'save_artifact',
  'list_skills',
  'read_skill',
  'list_notes',
  'save_note',
  'update_note',
  'delete_note',
]);

export const multiplayerToolAllowed = (name: string) => conversationTools.has(name);

import type { ToolDefinition } from './validation.ts';

/** Only personal bots advertise these; every request remains a human-approved draft. */
export const MULTIPLAYER_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'find_company_bots',
    description:
      'Find bots shared with you in your company when the user asks for another bot’s help. Returns owner, access and collaboration policy. Discovery does not grant access to private conversations or files.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: { query: { type: 'string', maxLength: 100 } },
    },
  },
  {
    name: 'request_bot_help',
    description:
      'Prepare a request to another company bot only when the user asks to collaborate. This creates a draft for your owner to review and send; it does not contact the recipient or start work. Include only the minimal request and artifact IDs the user explicitly selected to share. The receiving bot’s owner will see the entire sent request, attachments and resulting conversation. Never include private chat history, secrets or unrelated files. Do not wait or poll for results.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        publicationId: { type: 'string' },
        prompt: { type: 'string', minLength: 1, maxLength: 8000 },
        artifactIds: { type: 'array', items: { type: 'string' }, maxItems: 8 },
      },
      required: ['publicationId', 'prompt'],
    },
  },
  {
    name: 'check_bot_request',
    description:
      'Read the status or bounded result of a collaboration request you previously prepared, when the user asks. Does not send, approve, retry or automatically continue work. Other conversations remain private.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: { requestId: { type: 'string' } },
      required: ['requestId'],
    },
  },
];
export const MULTIPLAYER_TOOL_NAMES = MULTIPLAYER_TOOLS.map((tool) => tool.name);
