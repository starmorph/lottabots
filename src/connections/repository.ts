import { createConnectionCredentialTable } from '../storage/connection-credentials.ts';
import { repositoryIds, githubGrant, githubAccessPolicy } from '../../shared/contracts/github.ts';
import type { JsonValue } from '../../shared/contracts/validation.ts';
import { isInteger, parseJson } from '../../shared/contracts/validation.ts';
import type {
  ConnectionStore,
  ToolMetadata,
  ConnectionRecord,
  ConnectionGrant,
  OperationRow,
} from './types.ts';
import { ConnectionError, publicEndpoint } from './http.ts';

function invalid(message: string): never {
  throw new ConnectionError('invalid_metadata', message);
}
const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
const scalar = (value: unknown, label: string, max = 200) => {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0'))
    invalid(`Invalid ${label}.`);
  return value;
};
const integer = (value: unknown, label: string) => {
  if (!isInteger(value) || value < 0) invalid(`Invalid ${label}.`);
  return value;
};
function keys(
  value: unknown,
  allowed: readonly string[],
): asserts value is Record<string, unknown> {
  if (!plain(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    invalid('Only non-secret connection metadata may be stored.');
}
function strings(value: unknown, label: string, maxCount = 200, maxLength = 128) {
  if (!Array.isArray(value) || value.length > maxCount) invalid(`Invalid ${label}.`);
  return [...new Set(value.map((v: unknown) => scalar(v, label, maxLength)))];
}
function jsonValue(value: unknown, maxBytes = 1_000_000) {
  // SQL JSON serialization must never silently discard functions or convert
  // exotic values. Unknown result objects have already been redacted upstream.
  let nodes = 0;
  const walk = (v: unknown, depth: number): void => {
    if (++nodes > 100_000 || depth > 40) invalid('Metadata exceeds its structural limit.');
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return;
    if (typeof v === 'number' && Number.isFinite(v)) return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    if (plain(v)) {
      for (const item of Object.values(v)) walk(item, depth + 1);
      return;
    }
    invalid('Metadata must contain only JSON values.');
  };
  walk(value, 0);
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > maxBytes) invalid('Metadata exceeds its size limit.');
  return parseJson(encoded);
}
function toolMetadata(tool: unknown): ToolMetadata {
  keys(tool, ['name', 'description', 'inputSchema', 'outputSchema', 'effect']);
  if (tool.effect !== 'read' && tool.effect !== 'write') invalid('Invalid tool effect.');
  if (!plain(tool.inputSchema)) invalid('Invalid input schema.');
  return {
    name: scalar(tool.name, 'tool name', 128),
    description:
      typeof tool.description === 'string' && tool.description.length <= 4000
        ? tool.description
        : scalar(tool.description, 'tool description', 4000),
    inputSchema: jsonValue(tool.inputSchema, 100_000),
    ...(tool.outputSchema !== undefined
      ? { outputSchema: jsonValue(tool.outputSchema, 100_000) }
      : {}),
    effect: tool.effect,
  };
}
export function connectionMetadata(record: unknown): ConnectionRecord {
  keys(record, [
    'botId',
    'id',
    'pluginId',
    'definitionId',
    'name',
    'endpoint',
    'authProfile',
    'issuer',
    'clientId',
    'scopes',
    'createdAt',
    'version',
    'status',
    'statusMessage',
    'tools',
    'trustedAuthorizationOrigins',
    'repositoryIds',
    'githubSharedAccess',
  ]);
  if (
    typeof record.authProfile !== 'string' ||
    !['none', 'oauth', 'federation', 'api-key'].includes(record.authProfile)
  )
    invalid('Invalid authentication profile.');
  if (
    typeof record.status !== 'string' ||
    ![
      'not_connected',
      'connecting',
      'connected',
      'reconnect_required',
      'unsupported_auth',
      'error',
    ].includes(record.status)
  )
    invalid('Invalid connection status.');
  const result: ConnectionRecord = {
    id: scalar(record.id, 'connection ID', 150),
    pluginId: scalar(record.pluginId, 'plugin ID', 64),
    definitionId: scalar(record.definitionId, 'definition ID', 64),
    name: scalar(record.name, 'connection name', 100),
    endpoint: publicEndpoint(record.endpoint),
    authProfile: record.authProfile,
    createdAt: integer(record.createdAt, 'creation time'),
    version: integer(record.version, 'connection version'),
    status: record.status,
  };
  if (record.issuer !== undefined) result.issuer = publicEndpoint(record.issuer);
  if (record.botId !== undefined) result.botId = scalar(record.botId, 'bot ID', 150);
  if (record.clientId !== undefined)
    result.clientId = scalar(record.clientId, 'client identifier', 2048);
  if (record.scopes !== undefined)
    result.scopes = strings(record.scopes, 'scopes', 30, 200).filter(
      (scope) => scope !== 'offline_access',
    );
  if (record.statusMessage !== undefined) {
    if (typeof record.statusMessage !== 'string' || record.statusMessage.length > 1000)
      invalid('Invalid status explanation.');
    result.statusMessage = record.statusMessage;
  }
  if (record.tools !== undefined) {
    if (!Array.isArray(record.tools) || record.tools.length > 200)
      invalid('Invalid tool metadata.');
    result.tools = record.tools.map(toolMetadata);
    if (new Set(result.tools.map((t) => t.name)).size !== result.tools.length)
      invalid('Duplicate connector tool.');
  }
  if (record.trustedAuthorizationOrigins !== undefined)
    result.trustedAuthorizationOrigins = strings(
      record.trustedAuthorizationOrigins,
      'authorization origins',
      10,
      2048,
    ).map((origin) => {
      const url = new URL(publicEndpoint(origin));
      if (url.pathname !== '/') invalid('Authorization trust must name an origin.');
      return url.origin;
    });
  if (record.repositoryIds !== undefined)
    result.repositoryIds = repositoryIds(record.repositoryIds);
  if (record.githubSharedAccess !== undefined) {
    if (result.definitionId !== 'github-app') invalid('Shared GitHub access requires GitHub.');
    result.githubSharedAccess = githubAccessPolicy(record.githubSharedAccess);
  }
  jsonValue(result);
  return result;
}

/** Durable metadata and dispatch receipts. Credentials have no repository API. */
export class ConnectionRepository {
  declare store: ConnectionStore;
  constructor(store: ConnectionStore) {
    this.store = store;
  }
  async init() {
    await this.store.transaction(async () => {
      // Tenant DDL and RLS policies belong to the central Store migration. A
      // tenant connection must never create unscoped fallback tables.
      if (!this.store.tenantScoped)
        await this.store.query(`
        CREATE TABLE IF NOT EXISTS plugin_installations (id TEXT PRIMARY KEY, json JSONB NOT NULL);
        CREATE TABLE IF NOT EXISTS connections (id TEXT PRIMARY KEY, json JSONB NOT NULL);
        CREATE TABLE IF NOT EXISTS bot_connection_grants (connection_id TEXT NOT NULL REFERENCES connections(id), bot_id TEXT NOT NULL REFERENCES bots(id), json JSONB NOT NULL, PRIMARY KEY(connection_id,bot_id));
        CREATE TABLE IF NOT EXISTS connector_operations (task_id TEXT NOT NULL, call_id TEXT NOT NULL, connection_id TEXT NOT NULL, input_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','completed','unknown')), result JSONB, PRIMARY KEY(task_id,call_id));
      `);
      if (!this.store.tenantScoped)
        await createConnectionCredentialTable({ query: (sql) => this.store.query(sql) });
      await this.store.query(
        "UPDATE connector_operations SET state='unknown' WHERE state='pending'",
      );
    });
    return this;
  }
  async install(plugin: unknown) {
    keys(plugin, ['id', 'version']);
    const value = {
      id: scalar(plugin.id, 'plugin ID', 64),
      version: scalar(plugin.version, 'plugin version', 100),
    };
    const conflict = this.store.tenantScoped ? 'workspace_id,id' : 'id';
    await this.store.query(
      `INSERT INTO plugin_installations(id,json) VALUES ($1,$2) ON CONFLICT(${conflict}) DO UPDATE SET json=excluded.json`,
      [value.id, value],
    );
    return value;
  }
  async listInstallations() {
    return (
      await this.store.query<{ json: { id: string; version: string } }>(
        'SELECT json FROM plugin_installations ORDER BY id',
      )
    ).map((r) => r.json);
  }
  async saveConnection(record: unknown) {
    const value = connectionMetadata(record);
    await this.store.query(
      'INSERT INTO connections(id,json) VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET json=excluded.json',
      [value.id, value],
    );
    return value;
  }
  async connections() {
    return (
      await this.store.query<{ json: ConnectionRecord }>('SELECT json FROM connections ORDER BY id')
    ).map((r) => r.json);
  }
  async connection(id: string) {
    const [row] = await this.store.query<{ json: ConnectionRecord }>(
      'SELECT json FROM connections WHERE id=$1',
      [scalar(id, 'connection ID', 150)],
    );
    if (!row) throw new ConnectionError('not_found', 'Connection not found.');
    return row.json;
  }
  async grant(connectionId: string, botId: string, input: unknown) {
    keys(input, ['tools', 'allowWrites', 'repositoryIds', 'gitAccess', 'githubAccessSource']);
    if (
      input.githubAccessSource !== undefined &&
      input.githubAccessSource !== 'shared' &&
      input.githubAccessSource !== 'custom'
    )
      invalid('Invalid GitHub access source.');
    const githubAccessSource = input.githubAccessSource;
    const github =
      input.repositoryIds === undefined && input.gitAccess === undefined ? {} : githubGrant(input);
    if (typeof input.allowWrites !== 'boolean') invalid('Invalid write permission.');
    const tools = strings(input.tools, 'tool grants');
    return this.store.transaction(async () => {
      const connection = await this.connection(connectionId);
      await this.store.bot(botId);
      const [old] = await this.store.query<{ json: ConnectionGrant }>(
        'SELECT json FROM bot_connection_grants WHERE connection_id=$1 AND bot_id=$2',
        [connectionId, botId],
      );
      const grant = {
        connectionId,
        botId,
        tools,
        allowWrites: input.allowWrites,
        ...github,
        ...(githubAccessSource ? { githubAccessSource } : {}),
        version: (old?.json.version || 0) + 1,
      };
      await this.store.query(
        'INSERT INTO bot_connection_grants(connection_id,bot_id,json) VALUES ($1,$2,$3) ON CONFLICT(connection_id,bot_id) DO UPDATE SET json=excluded.json',
        [connectionId, botId, grant],
      );
      await this.saveConnection({ ...connection, version: connection.version + 1 });
      return grant;
    });
  }
  async grants(connectionId: string) {
    return (
      await this.store.query<{ json: ConnectionGrant }>(
        'SELECT json FROM bot_connection_grants WHERE connection_id=$1 ORDER BY bot_id',
        [scalar(connectionId, 'connection ID', 150)],
      )
    ).map((r) => r.json);
  }
  async botGrants(botId: string) {
    return (
      await this.store.query<{ json: ConnectionGrant }>(
        'SELECT json FROM bot_connection_grants WHERE bot_id=$1 ORDER BY connection_id',
        [scalar(botId, 'bot ID', 150)],
      )
    ).map((r) => r.json);
  }
  async reserveOperation({
    taskId,
    callId,
    connectionId,
    inputHash,
  }: {
    taskId: string;
    callId: string;
    connectionId: string;
    inputHash: string;
  }): Promise<
    | { fresh: true }
    | { fresh: false; state: string; result: JsonValue; inputHash: string; connectionId: string }
  > {
    for (const [value, label] of [
      [taskId, 'task ID'],
      [callId, 'call ID'],
      [connectionId, 'connection ID'],
    ])
      scalar(value, label, 150);
    if (typeof inputHash !== 'string' || !/^[a-f0-9]{64}$/.test(inputHash))
      invalid('Invalid operation input hash.');
    return this.store.transaction(async () => {
      const rows = await this.store.query(
        "INSERT INTO connector_operations(task_id,call_id,connection_id,input_hash,state) VALUES ($1,$2,$3,$4,'pending') ON CONFLICT(task_id,call_id) DO NOTHING RETURNING task_id",
        [taskId, callId, connectionId, inputHash],
      );
      if (rows.length) return { fresh: true };
      const [row] = await this.store.query<OperationRow>(
        'SELECT state,result,input_hash,connection_id FROM connector_operations WHERE task_id=$1 AND call_id=$2',
        [taskId, callId],
      );
      return {
        fresh: false,
        state: row.state,
        result: row.result,
        inputHash: row.input_hash,
        connectionId: row.connection_id,
      };
    });
  }
  async finishOperation(taskId: string, callId: string, state: string, result: unknown = null) {
    scalar(taskId, 'task ID', 150);
    scalar(callId, 'call ID', 150);
    if (!['completed', 'unknown'].includes(state)) invalid('Invalid operation state.');
    const value = jsonValue(result);
    const rows = await this.store.query<Pick<OperationRow, 'state' | 'result'>>(
      "UPDATE connector_operations SET state=$3,result=$4 WHERE task_id=$1 AND call_id=$2 AND state='pending' RETURNING state,result",
      [taskId, callId, state, value],
    );
    if (rows.length) return rows[0];
    const [previous] = await this.store.query<Pick<OperationRow, 'state' | 'result'>>(
      'SELECT state,result FROM connector_operations WHERE task_id=$1 AND call_id=$2',
      [taskId, callId],
    );
    if (!previous) throw new ConnectionError('not_found', 'Connector operation not found.');
    return previous;
  }
}
