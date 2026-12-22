import type { ToolDefinition } from './model.ts';
import { isRecord } from './validation.ts';

export type CodingAgent = 'codex' | 'claude_code' | 'builtin';
export type CodingInput = { agent: CodingAgent; prompt: string; directory: string };
export function codingInput(value: unknown): CodingInput {
  if (!isRecord(value) || !['codex', 'claude_code', 'builtin'].includes(String(value.agent)))
    throw new Error('Select codex or claude_code');
  if (typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > 16000)
    throw new Error('Coding instructions must contain 1–16000 characters');
  const directory = value.directory ?? '.';
  if (
    typeof directory !== 'string' ||
    directory.length > 240 ||
    (directory !== '.' &&
      !directory.split('/').every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_. -]*$/.test(part)))
  )
    throw new Error('Use a relative project directory inside the bot sandbox');
  return {
    agent:
      value.agent === 'builtin' ? 'builtin' : value.agent === 'codex' ? 'codex' : 'claude_code',
    prompt: value.prompt,
    directory,
  };
}
export const CODING_TOOLS: ToolDefinition[] = [
  {
    name: 'run_command',
    description:
      'Run a shell command in this bot’s sandbox without a desktop or installed skill. Use for cloning public repositories, editing code, installing dependencies and running tests. Working directory /home/bot/workspace. Write deliverables to outputs/. No host credentials. Commands have a two-minute limit and are never automatically retried.',
    input_schema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'coding_agent',
    description:
      'Delegate a bounded coding task to Codex CLI or Claude Code in this bot’s existing sandbox. The configured model provider must match the agent. Uses backend workload identity; no API keys or identity files enter the sandbox. Read the repo’s instructions first and include relevant task context. Runs up to ten minutes; returns output, exit status and deliverables. No automatic retries or interactive login. Repositories outside files/ last only as long as the sandbox.',
    input_schema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['codex', 'claude_code'] },
        prompt: { type: 'string', maxLength: 16000 },
        directory: {
          type: 'string',
          description:
            'Existing directory relative to /home/bot/workspace, e.g. projects/my-repo. Defaults to .',
        },
      },
      required: ['agent', 'prompt'],
      additionalProperties: false,
    },
  },
];
