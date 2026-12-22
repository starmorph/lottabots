import { isRecord } from './validation.ts';
import { parseResultPayload, RESULT_BYTES_LIMIT, type ResultPayload } from './result-outbox.ts';

export type ResultFileReference = {
  version: 1;
  location: string;
  key: string;
  bytes: number;
  sha256: string;
};
export type ResultFileEnvelope = Omit<ResultPayload, 'files' | 'outputs' | 'skills'> & {
  fileBundle: ResultFileReference | null;
};
export function parseResultFileReference(value: unknown): ResultFileReference {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !['version', 'location', 'key', 'bytes', 'sha256'].includes(key),
    ) ||
    value.version !== 1 ||
    typeof value.location !== 'string' ||
    !value.location ||
    value.location.length > 512 ||
    typeof value.key !== 'string' ||
    !/^result-files\/[a-f0-9]{64}\/[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(value.key) ||
    typeof value.bytes !== 'number' ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 2 ||
    value.bytes > RESULT_BYTES_LIMIT ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.sha256)
  )
    throw new Error('Invalid result file reference');
  return {
    version: 1,
    location: value.location,
    key: value.key,
    bytes: value.bytes,
    sha256: value.sha256,
  };
}
export function parseResultFileEnvelope(value: unknown): ResultFileEnvelope {
  if (
    !isRecord(value) ||
    !Object.hasOwn(value, 'fileBundle') ||
    ['files', 'outputs', 'skills'].some((key) => Object.hasOwn(value, key))
  )
    throw new Error('Invalid external result payload');
  const { fileBundle, ...output } = value;
  return {
    ...parseResultPayload(output),
    fileBundle: fileBundle === null ? null : parseResultFileReference(fileBundle),
  };
}
