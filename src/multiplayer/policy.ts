import { BOT_INSTRUCTIONS_MAX_LENGTH } from '../../shared/contracts/bot-instructions.ts';
import {
  DEFAULT_MULTIPLAYER_POLICY,
  MULTIPLAYER_GUEST_TOOLS,
} from '../../shared/contracts/multiplayer.ts';
import type {
  MultiplayerArchiveInput,
  MultiplayerPolicy,
  MultiplayerPolicyInput,
} from '../../shared/contracts/multiplayer.ts';
import { normalizeEnabledTools } from '../../shared/contracts/tool-capability.ts';
import { record } from '../../shared/contracts/validation.ts';

export class MultiplayerError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 422, code = 'multiplayer_invalid') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function denied(): never {
  throw new MultiplayerError(
    'This bot or conversation is not available to you.',
    404,
    'multiplayer_unavailable',
  );
}
export function boundedText(value: unknown, name: string, max: number, optional = false): string {
  if (value === undefined && optional) return '';
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.length > max ||
    (!optional && !value.trim())
  )
    throw new MultiplayerError(
      `${name} must contain ${optional ? 'at most' : '1 to'} ${max} characters.`,
    );
  return value.trim();
}
export function identifierValue(value: unknown, name = 'ID'): string {
  const id = boundedText(value, name, 150);
  if (!/^[a-zA-Z0-9_:.-]+$/.test(id)) throw new MultiplayerError(`Invalid ${name}.`);
  return id;
}
export function parseArchiveInput(value: unknown): MultiplayerArchiveInput {
  const { archived } = record(value);
  if (typeof archived !== 'boolean') throw new MultiplayerError('archived must be true or false.');
  return { archived };
}
export function identifiers(value: unknown, max = 12): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max)
    throw new MultiplayerError(`Select up to ${max} items.`);
  return [...new Set(value.map((item) => identifierValue(item)))];
}
export function defaultPolicy(): MultiplayerPolicy {
  return { ...DEFAULT_MULTIPLAYER_POLICY, guestTools: [], allowedBotIds: [] };
}
export function parsePolicy(value: unknown): MultiplayerPolicy {
  const input = record(value);
  if (!['private', 'invited', 'company'].includes(String(input.visibility)))
    throw new MultiplayerError('Choose private, invited, or company visibility.');
  if (input.access !== 'chat' && input.access !== 'request')
    throw new MultiplayerError('Choose chat or request access.');
  if (
    input.outgoing !== 'off' &&
    input.outgoing !== 'own' &&
    input.outgoing !== 'selected' &&
    input.outgoing !== 'company'
  )
    throw new MultiplayerError('Choose an outgoing collaboration scope.');
  if (typeof input.incoming !== 'boolean')
    throw new MultiplayerError('Incoming requests must be explicitly enabled.');
  const tools = normalizeEnabledTools(input.guestTools);
  if (tools.some((tool) => !MULTIPLAYER_GUEST_TOOLS.includes(tool)))
    throw new MultiplayerError('A tool is unavailable in guest conversations.');
  const visibility = input.visibility;
  if (visibility !== 'private' && visibility !== 'invited' && visibility !== 'company')
    throw new MultiplayerError('Invalid visibility.');
  if (visibility === 'private' && input.incoming)
    throw new MultiplayerError(
      'Invite coworkers or select company visibility before accepting requests.',
    );
  return {
    visibility,
    access: input.access,
    description: boundedText(input.description, 'Description', 500, true),
    sharedInstructions: boundedText(
      input.sharedInstructions,
      'Shared instructions',
      BOT_INSTRUCTIONS_MAX_LENGTH,
      true,
    ),
    guestTools: tools,
    outgoing: input.outgoing,
    allowedBotIds: identifiers(input.allowedBotIds, 40),
    incoming: input.incoming,
  };
}
export function parsePolicyInput(value: unknown): MultiplayerPolicyInput {
  const input = record(value);
  if (
    typeof input.expectedRevision !== 'number' ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 1
  )
    throw new MultiplayerError(
      'Refresh this bot before changing its settings.',
      409,
      'multiplayer_conflict',
    );
  return { expectedRevision: input.expectedRevision, policy: parsePolicy(input.policy) };
}
