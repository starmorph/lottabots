import { isRecord } from '../../shared/contracts/validation.ts';
import { text } from '../store.ts';

export function fields(value: unknown, allowed: readonly string[]) {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error('Unsupported fields');
  return value;
}
export function identifier(value: unknown, label = 'ID'): string {
  const id = text(value, label, 100);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) throw new Error(`Invalid ${label}`);
  return id;
}
export function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('A current revision is required');
  return value;
}
export function names(value: unknown, limit = 60): string[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error('Invalid selection');
  const result = value.map((item: unknown) => identifier(item));
  if (new Set(result).size !== result.length) throw new Error('Duplicate selection');
  return result;
}
