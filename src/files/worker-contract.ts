import { record } from '../../shared/contracts/validation.ts';

export type ReadDocumentRequest = { kind: 'read'; bytes: Uint8Array };
export type CreateDocumentRequest = {
  kind: 'create';
  format: string;
  title: string;
  paragraphs?: unknown;
  sheets?: unknown;
  slides?: unknown;
};
export type ReadPageRequest = { kind: 'page'; html: string; url: string };
export type FileWorkerRequest = ReadDocumentRequest | CreateDocumentRequest | ReadPageRequest;
export type ReadDocumentResult = {
  text: string;
  truncated: boolean;
  sectionCount: number;
  notice: string;
};
export type CreateDocumentResult = { base64: string; preview: string; format: string };
export type ReadPageResult = {
  title: string;
  text: string;
  truncated: boolean;
  links: { text: string; url: string }[];
};
export type FileWorkerResult = ReadDocumentResult | CreateDocumentResult | ReadPageResult;

/** Worker data crosses a structured-clone boundary and must be narrowed at entry. */
export function parseFileWorkerRequest(value: unknown): FileWorkerRequest {
  const input = record(value);
  if (input.kind === 'read' && input.bytes instanceof Uint8Array)
    return { kind: input.kind, bytes: input.bytes };
  if (input.kind === 'page' && typeof input.html === 'string' && typeof input.url === 'string')
    return { kind: input.kind, html: input.html, url: input.url };
  if (
    input.kind === 'create' &&
    typeof input.format === 'string' &&
    typeof input.title === 'string'
  )
    return {
      kind: input.kind,
      format: input.format,
      title: input.title,
      paragraphs: input.paragraphs,
      sheets: input.sheets,
      slides: input.slides,
    };
  throw new Error('Invalid document worker request');
}
