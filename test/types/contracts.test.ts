// Compile-only contract regression tests. This file is not executed by node:test.
// Each negative assertion must remain a compiler error; unused directives fail tsc.
import { fileWorker } from '../../src/files/worker-client.ts';
import type {
  FileWorkerRequest,
  FileWorkerResult,
  ReadDocumentResult,
  ReadPageResult,
} from '../../src/files/worker-contract.ts';
import type { ToolPolicy } from '../../shared/contracts/tool-capability.ts';
import type { Authorization } from '../../shared/contracts/entities.ts';

declare function expectType<T>(value: T): void;
declare const request: FileWorkerRequest;

expectType<Promise<ReadDocumentResult>>(fileWorker({ kind: 'read', bytes: new Uint8Array() }));
expectType<Promise<ReadPageResult>>(
  fileWorker({ kind: 'page', html: '<p>Test</p>', url: 'https://example.com' }),
);
expectType<Promise<FileWorkerResult>>(fileWorker(request));

// @ts-expect-error Reading a document requires bytes, not a document creation payload.
fileWorker({ kind: 'read', format: 'docx', title: 'Invalid' });
// @ts-expect-error The page parser requires its URL as well as its HTML.
fileWorker({ kind: 'page', html: '<p>Test</p>' });
expectType<Promise<ReadDocumentResult>>(
  // @ts-expect-error A page result cannot be consumed as a document extraction result.
  fileWorker({ kind: 'page', html: '', url: 'https://example.com' }),
);

const policy = {
  version: 1,
  catalogVersion: 1,
  botRevision: 3,
  enabledTools: ['files'],
} satisfies ToolPolicy;
expectType<ToolPolicy>(policy);
// @ts-expect-error Policy versions are protocol literals, not arbitrary numbers.
expectType<ToolPolicy>({ ...policy, version: 2 });
// @ts-expect-error Tools must come from the capability catalog.
expectType<ToolPolicy>({ ...policy, enabledTools: ['unknown_tool'] });

expectType<Authorization>({ userId: 'user', workspaceId: 'workspace', authorizationVersion: 1 });
// @ts-expect-error Tenant effects require the captured authorization version.
expectType<Authorization>({ userId: 'user', workspaceId: 'workspace' });
