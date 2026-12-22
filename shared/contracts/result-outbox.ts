import type { Authorization } from './entities.ts';
import { isRecord } from './validation.ts';
import { parseOutputCapture, type OutputCapture } from './command-output.ts';

export const RESULT_BYTES_LIMIT = 36_000_000;
export type ResultIdentity = {
  taskId: string;
  callId: string;
  attemptId: string;
  executionId: string;
  sessionId: string;
  desktopEpoch: number;
  authorization?: Authorization;
};
export type ResultReservation = {
  version: 1 | 2;
  /** Version 2 requires file bundles in this private storage location. */
  fileStorageLocation?: string;
  id: string;
  token: string;
  workspaceId?: string;
  /** Absent on older coordinators whose result decoder rejects capture metadata. */
  outputCaptureVersion?: 1;
};
export type ResultReference = { id: string; digest: string };
export type ResultPayload = {
  stdout?: string;
  stderr?: string;
  error?: string;
  exitCode?: number;
  outputCapture?: OutputCapture;
  files?: { path: string; base64: string }[];
  outputs?: { name: string; mime: string; base64: string }[];
  skills?: { name: string; files: Record<string, string> }[];
};
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0');
export function parseResultReservation(value: unknown): ResultReservation {
  if (
    !isRecord(value) ||
    (value.version !== 1 && value.version !== 2) ||
    (value.version === 1 && value.fileStorageLocation !== undefined) ||
    (value.version === 2 && !text(value.fileStorageLocation)) ||
    !uuid(value.id) ||
    typeof value.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.token) ||
    (value.outputCaptureVersion !== undefined && value.outputCaptureVersion !== 1) ||
    (value.workspaceId !== undefined && !text(value.workspaceId))
  )
    throw new Error('Invalid result reservation');
  return {
    version: value.version,
    ...(value.version === 2 ? { fileStorageLocation: String(value.fileStorageLocation) } : {}),
    id: value.id,
    token: value.token,
    ...(value.outputCaptureVersion === 1 ? { outputCaptureVersion: 1 } : {}),
    ...(value.workspaceId === undefined ? {} : { workspaceId: value.workspaceId }),
  };
}
export function parseResultIdentity(value: unknown): ResultIdentity {
  if (
    !isRecord(value) ||
    !text(value.taskId) ||
    !text(value.callId) ||
    !text(value.attemptId) ||
    !text(value.executionId) ||
    !text(value.sessionId) ||
    typeof value.desktopEpoch !== 'number' ||
    !Number.isSafeInteger(value.desktopEpoch) ||
    value.desktopEpoch < 0
  )
    throw new Error('Invalid result identity');
  let authorization: Authorization | undefined;
  if (value.authorization !== undefined) {
    const scope = value.authorization;
    if (
      !isRecord(scope) ||
      !text(scope.userId) ||
      !text(scope.workspaceId) ||
      typeof scope.authorizationVersion !== 'number' ||
      !Number.isSafeInteger(scope.authorizationVersion) ||
      scope.authorizationVersion < 0
    )
      throw new Error('Invalid result authorization');
    authorization = {
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      authorizationVersion: scope.authorizationVersion,
    };
  }
  return {
    taskId: value.taskId,
    callId: value.callId,
    attemptId: value.attemptId,
    executionId: value.executionId,
    sessionId: value.sessionId,
    desktopEpoch: value.desktopEpoch,
    ...(authorization ? { authorization } : {}),
  };
}
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error('Invalid result fields');
}
function entries(value: unknown, limit: number): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > limit || !value.every(isRecord))
    throw new Error('Invalid result entries');
  return value;
}
export function parseResultPayload(value: unknown): ResultPayload {
  if (!isRecord(value)) throw new Error('Invalid result payload');
  keys(value, [
    'stdout',
    'stderr',
    'error',
    'exitCode',
    'files',
    'outputs',
    'skills',
    'outputCapture',
  ]);
  const result: ResultPayload = {};
  for (const key of ['stdout', 'stderr', 'error'] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'string') throw new Error('Invalid result text');
    result[key] = value[key];
  }
  if (value.exitCode !== undefined) {
    if (typeof value.exitCode !== 'number' || !Number.isSafeInteger(value.exitCode))
      throw new Error('Invalid result exit code');
    result.exitCode = value.exitCode;
  }
  if (value.outputCapture !== undefined) {
    result.outputCapture = parseOutputCapture(value.outputCapture);
  }
  if (value.files !== undefined)
    result.files = entries(value.files, 100).map((file) => {
      keys(file, ['path', 'base64']);
      if (!text(file.path) || typeof file.base64 !== 'string')
        throw new Error('Invalid result file');
      return { path: file.path, base64: file.base64 };
    });
  if (value.outputs !== undefined)
    result.outputs = entries(value.outputs, 8).map((file) => {
      keys(file, ['name', 'mime', 'base64']);
      if (!text(file.name) || !text(file.mime) || typeof file.base64 !== 'string')
        throw new Error('Invalid result output');
      return { name: file.name, mime: file.mime, base64: file.base64 };
    });
  if (value.skills !== undefined)
    result.skills = entries(value.skills, 100).map((skill) => {
      keys(skill, ['name', 'files']);
      if (!text(skill.name) || !isRecord(skill.files) || Object.keys(skill.files).length > 1000)
        throw new Error('Invalid result skill');
      const files: Record<string, string> = {};
      for (const path of Object.keys(skill.files).sort()) {
        if (!text(path) || typeof skill.files[path] !== 'string')
          throw new Error('Invalid result skill file');
        Object.defineProperty(files, path, { value: skill.files[path], enumerable: true });
      }
      return { name: skill.name, files };
    });
  return result;
}
/** Fixed field order plus sorted skill paths gives exact bytes for every retry. */
export function encodeResult(value: unknown): string {
  const encoded = JSON.stringify(parseResultPayload(value));
  if (new TextEncoder().encode(encoded).byteLength > RESULT_BYTES_LIMIT)
    throw new Error('Result payload exceeds storage limit');
  return encoded;
}
