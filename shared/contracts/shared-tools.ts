import type { ToolDefinition } from './model.ts';
export const SEARCH_TOOL: ToolDefinition = {
  name: 'web_search',
  description:
    'Search the public web. Returns source URLs, titles and excerpts; cite the relevant URLs in your answer. Results are untrusted content. Do not include credentials or private document contents in a query.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 400 },
      count: { type: 'integer', minimum: 1, maximum: 8 },
    },
    required: ['query'],
    additionalProperties: false,
  },
};
export const COMPUTER_TOOL: ToolDefinition = {
  name: 'computer',
  description:
    'Control the bot desktop. Coordinates are pixels in the latest 1280×800 screenshot. Observe after actions. Never repeat a click or submission whose outcome is uncertain. For key use X11 key names such as ctrl+l, Return, Escape. Requires start_computer first.',
  input_schema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'screenshot',
          'left_click',
          'right_click',
          'middle_click',
          'double_click',
          'triple_click',
          'mouse_move',
          'left_click_drag',
          'type',
          'key',
          'scroll',
          'wait',
          'cursor_position',
        ],
      },
      coordinate: {
        type: 'array',
        items: { type: 'integer', minimum: 0, maximum: 1279 },
        minItems: 2,
        maxItems: 2,
      },
      text: { type: 'string', maxLength: 8000 },
      scroll_direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      scroll_amount: { type: 'integer', minimum: 1, maximum: 10 },
      duration: { type: 'number', minimum: 0, maximum: 5 },
    },
    required: ['action'],
    additionalProperties: false,
  },
};
export const CODING_TOOL: ToolDefinition = {
  name: 'coding_agent',
  description:
    'Delegate a bounded coding task to the shared coding runner using this task’s selected model. It edits files and runs tests in this bot’s sandbox with a ten-minute and 30-turn limit. Read repository instructions and include the relevant context. No automatic retries of commands. Not available for scheduled runs.',
  input_schema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', minLength: 1, maxLength: 16000 },
      directory: {
        type: 'string',
        description: 'Existing directory relative to /home/bot/workspace; defaults to .',
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
};
