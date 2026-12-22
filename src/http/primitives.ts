import type { IncomingMessage, ServerResponse } from 'node:http';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { CommandResult } from '../session.ts';
export const stringField = (value: unknown, name: string): string => {
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value;
};
export const optionalString = (value: unknown, name: string): string | undefined =>
  value === undefined ? undefined : stringField(value, name);
export const booleanField = (value: unknown, name: string): boolean => {
  if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`);
  return value;
};
export const optionalBoolean = (value: unknown, name: string): boolean | undefined =>
  value === undefined ? undefined : booleanField(value, name);
export const commandResult = (value: unknown): CommandResult => {
  if (!isRecord(value)) throw new Error('Invalid command result');
  const result: CommandResult = {};
  for (const key of ['error', 'jpeg', 'text'] as const) {
    const field = value[key];
    if (field === undefined) continue;
    if (typeof field !== 'string') throw new Error('Invalid command result');
    result[key] = field;
  }
  for (const key of ['x', 'y'] as const) {
    const field = value[key];
    if (field === undefined) continue;
    if (typeof field !== 'number' || !Number.isFinite(field))
      throw new Error('Invalid command result');
    result[key] = field;
  }
  return result;
};
export const stringArray = (value: unknown): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item: unknown) => typeof item === 'string'))
    throw new Error('Artifact IDs must be strings');
  return value as string[];
};
export const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
  return true;
};
export async function body(req: IncomingMessage, limit = 6_000_000) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const item of req) {
    const chunk = Buffer.isBuffer(item) ? item : Buffer.from(String(item));
    size += chunk.length;
    if (size > limit) throw new Error('Request exceeds size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export async function data(req: IncomingMessage, limit?: number): Promise<unknown> {
  const raw = await body(req, limit);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw) || '{}');
  } catch {
    // SyntaxError messages can include submitted secrets, command output or tokens.
    throw new Error('Request body must be valid JSON');
  }
}

export function end(res: ServerResponse, content?: Buffer) {
  res.end(content);
  return true;
}
