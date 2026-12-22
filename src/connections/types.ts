import type { JsonValue, JsonObject } from '../../shared/contracts/validation.ts';
import type { Store } from '../store.ts';
export type ConnectionScope = Readonly<{ workspaceId: string; userId: string }>;
export type ConnectionContext = {
  workspaceId?: string;
  userId?: string;
  authorize?: () => Promise<unknown>;
};
export type ConnectionFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;
export type ToolMetadata = {
  name: string;
  description: string;
  inputSchema: JsonValue;
  outputSchema?: JsonValue;
  effect: 'read' | 'write';
};
export type CompiledTool = ToolMetadata & {
  validateInput: (value: unknown) => Promise<boolean>;
  validateOutput?: (value: unknown) => Promise<boolean>;
};
export type ConnectorClient = {
  isAlive?: () => boolean;
  listTools: () => Promise<ToolMetadata[]>;
  callTool: (name: string, args: unknown) => Promise<unknown>;
  close?: () => void;
};
export type AdapterFactory = (input: {
  endpoint: string;
  accessToken?: string;
  fetch: ConnectionFetch;
}) => ConnectorClient | Promise<ConnectorClient>;
export type ConnectionDefinition = {
  id: string;
  name: string;
  transport: 'mcp' | 'api';
  endpoint?: string;
  adapter?: string;
  authProfiles: string[];
  scopes: string[];
};
export type PluginManifest = {
  id: string;
  name: string;
  version: string;
  description: string;
  connections: ConnectionDefinition[];
  skills: { name: string; source: string }[];
};
export type ConnectionRecord = {
  botId?: string;
  id: string;
  pluginId: string;
  definitionId: string;
  name: string;
  endpoint: string;
  authProfile: string;
  createdAt: number;
  version: number;
  status: string;
  repositoryIds?: number[];
  githubSharedAccess?: import('../../shared/contracts/github.ts').GitHubAccessPolicy;
  issuer?: string;
  clientId?: string;
  scopes?: string[];
  statusMessage?: string;
  tools?: ToolMetadata[];
  trustedAuthorizationOrigins?: string[];
};
export type ConnectionGrant = {
  githubAccessSource?: 'shared' | 'custom';
  connectionId: string;
  botId: string;
  tools: string[];
  repositoryIds?: number[];
  gitAccess?: import('../../shared/contracts/github.ts').GitAccess;
  allowWrites: boolean;
  version: number;
};
export type OperationRow = {
  state: string;
  result: JsonValue;
  input_hash: string;
  connection_id: string;
};
export type OAuthProvider = {
  resource: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tokenEndpointAuthMethod?: string;
  scopes: readonly string[];
  includeResource?: boolean;
  allowMissingExpiry?: boolean;
  authorizationScopeParameter?: string;
  authorizationScopeSeparator?: string;
  tokenScopeSeparator?: string;
  tokenResponseProfile?: string;
};
export type ProviderStatus = {
  availability: string;
  statusMessage: string;
  readonly oauth?: OAuthProvider;
};
export type DiscoveryMetadata = {
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string | null;
  clientMetadataSupported?: boolean;
  scopes: readonly string[];
};
export type ConnectorSession = ConnectionContext & {
  persistent?: boolean;
  sessionId: string;
  expiresAt: number;
  checked: boolean;
  token?: string;
  client?: ConnectorClient;
  tools?: CompiledTool[];
};
export type ConnectorResult = {
  isError: boolean;
  content: { type: 'text'; text: string }[];
  structuredContent?: JsonValue;
  modelContent?: unknown[];
};
export type ConnectionStore = Pick<
  Store,
  'transaction' | 'query' | 'bot' | 'tenantScoped' | 'workspaceId'
>;
export type JsonSchema = JsonObject | boolean;
