import { HEADER_SCHEMES } from './bot-credentials.ts';
import type { CredentialMetadata } from './bot-credentials.ts';
import type { ToolDefinition } from './model.ts';

/** Public metadata only. Never add values, ciphertext, or decryption credentials. */
export type SecretSpec = {
  name: string;
  purpose: string;
  kind: 'http-header' | 'text';
  access?: CredentialMetadata;
};
export type SecretRequest = SecretSpec & {
  id: string;
  botId: string;
  taskId: string | null;
  replaces?: { id: string; version: string };
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'saved' | 'cancelled';
};
export type VaultSecret = SecretSpec & {
  id: string;
  botId: string;
  version: string;
  requestId?: string;
  createdAt: number;
  status: 'stored' | 'connecting' | 'connected' | 'disconnecting' | 'unknown';
};
export type VaultState = {
  available: boolean;
  capabilities?: { automaticConnection: true };
  requests: SecretRequest[];
  secrets: VaultSecret[];
};
export const REQUEST_SECRET_TOOL: ToolDefinition = {
  name: 'request_secret',
  description:
    'Ask the user to supply a credential through a secure form in this bot’s chat. Only request credentials needed for the user’s task. Never include a secret value. The user reviews the exact scope and submits the form. HTTP credentials are then automatically connected to this bot; text secrets remain storage-only. Work does not automatically resume. Text secrets are storage-only; HTTP credentials use this bot’s Render broker. Never ask for credentials in chat text.',
  input_schema: {
    type: 'object',
    properties: {
      name: { type: 'string', maxLength: 80 },
      purpose: { type: 'string', maxLength: 500 },
      kind: { type: 'string', enum: ['http-header', 'text'] },
      domain: { type: 'string', description: 'Exact public API hostname; required for HTTP.' },
      methods: { type: 'array', items: { type: 'string' }, maxItems: 7 },
      paths: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 50,
        description:
          'Required for HTTP: exact paths without queries or wildcards. Use an explicit empty array only when the user authorized all paths on this exact host; the secure form displays that scope.',
      },
      header: { type: 'string', description: 'Header name, e.g. Authorization.' },
      bearer: {
        type: 'boolean',
        description: 'Legacy choice when scheme is omitted: prefix with Bearer.',
      },
      scheme: {
        type: 'string',
        enum: [...HEADER_SCHEMES],
        description:
          'Public authentication scheme. Use client-id for Unsplash access keys. Overrides bearer. The user enters only the key or already-encoded Basic credential, never the scheme prefix.',
      },
    },
    required: ['name', 'purpose', 'kind'],
    additionalProperties: false,
  },
};

/** Values are never accepted or returned by these tools. */
export const VAULT_TOOLS: ToolDefinition[] = [
  REQUEST_SECRET_TOOL,
  {
    name: 'list_secrets',
    description:
      'Inspect this bot’s saved secret metadata and pending forms. Reports stored versus connected access without revealing values. Use this to verify a save or connection before making a claim. No sandbox is started.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'manage_secret',
    description:
      'Manage a secret belonging to this bot, only as requested by the user. Actions: replace opens a secure replacement input (disconnect first); connect grants the saved exact HTTP scope through Render; disconnect removes that grant but keeps the encrypted value; delete removes both; cancel closes a pending form; review reads actual broker state after an uncertain operation without retrying it. First connection prepares an isolated group; if an old sandbox is running, direct the user to Connect in Library to replace it. Later HTTP grant changes update the existing private group. Never claim provider key revocation. Never include a secret value. Text secrets are storage-only. Use format to correct the public HTTP scheme on an existing secret without reentering its value.',
    input_schema: {
      type: 'object',
      properties: {
        scheme: {
          type: 'string',
          enum: [...HEADER_SCHEMES],
          description:
            'Required only for format: correct the public header scheme without reading or changing the value, hostname, methods or paths.',
        },
        id: { type: 'string', description: 'ID returned by list_secrets or request_secret.' },
        action: {
          type: 'string',
          enum: ['replace', 'connect', 'disconnect', 'delete', 'cancel', 'review', 'format'],
        },
      },
      required: ['id', 'action'],
      additionalProperties: false,
    },
  },
];

export type SecretSubmission = { secret: VaultSecret; connectionError?: string };
