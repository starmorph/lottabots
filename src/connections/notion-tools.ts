import type { JsonObject } from '../../shared/contracts/validation.ts';
import type { ToolMetadata } from './types.ts';

export const NOTION_ENDPOINT = 'https://api.notion.com/v1/';
export const NOTION_DEFINITION = 'notion-api-token';
export function isNotionToken(value: {
  pluginId: string;
  definitionId: string;
  authProfile: string;
  endpoint: string;
}) {
  return (
    value.pluginId === 'notion' &&
    value.definitionId === NOTION_DEFINITION &&
    value.authProfile === 'api-key' &&
    value.endpoint === NOTION_ENDPOINT
  );
}

type Operation = ToolMetadata & {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  idField?: string;
};
const id: JsonObject = {
  type: 'string',
  pattern:
    '^(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$',
};
const object: JsonObject = { type: 'object', additionalProperties: true };
const text: JsonObject = { type: 'string', maxLength: 2000 };
const pagination = {
  start_cursor: { type: 'string', maxLength: 512 },
  page_size: { type: 'integer', minimum: 1, maximum: 100 },
};
const richText: JsonObject = { type: 'array', items: object, minItems: 1, maxItems: 100 };
const children: JsonObject = { type: 'array', items: object, minItems: 1, maxItems: 100 };

function operation(
  name: string,
  description: string,
  method: Operation['method'],
  path: string,
  properties: JsonObject,
  required: string[] = [],
  idField?: string,
  effect: ToolMetadata['effect'] = method === 'GET' ? 'read' : 'write',
): Operation {
  return {
    name: `notion_${name}`,
    description,
    method,
    path,
    idField,
    effect,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}

/** Fixed REST routes only. Notion controls content access; local grants control tools.
 * Bodies use Notion's JSON objects, validated by the provider after bounded schema validation.
 * No arbitrary URL, user impersonation, workspace transfer or Notion Agent operations. */
export const NOTION_OPERATIONS: readonly Operation[] = [
  operation(
    'search',
    'Search titles of pages and data sources shared with this integration. This is not full-text search. Follow next_cursor explicitly.',
    'POST',
    'search',
    { query: text, ...pagination, sort: object, filter: object },
    [],
    undefined,
    'read',
  ),
  operation(
    'retrieve_page',
    'Read page properties. Use list_block_children for its content; nested blocks require separate reads.',
    'GET',
    'pages/{id}',
    { page_id: id },
    ['page_id'],
    'page_id',
  ),
  operation(
    'retrieve_block',
    'Read a single block shared with the integration.',
    'GET',
    'blocks/{id}',
    { block_id: id },
    ['block_id'],
    'block_id',
  ),
  operation(
    'list_block_children',
    'Read one page of child blocks. Follow next_cursor and has_children explicitly to read the complete document.',
    'GET',
    'blocks/{id}/children',
    { block_id: id, ...pagination },
    ['block_id'],
    'block_id',
  ),
  operation(
    'retrieve_database',
    'Read a database and its data source IDs. Query a data source to read rows.',
    'GET',
    'databases/{id}',
    { database_id: id },
    ['database_id'],
    'database_id',
  ),
  operation(
    'retrieve_data_source',
    'Read a data source schema and properties. Takes a data source ID, not the database ID from a Notion URL: call retrieve_database first and use one of its data source IDs.',
    'GET',
    'data_sources/{id}',
    { data_source_id: id },
    ['data_source_id'],
    'data_source_id',
  ),
  operation(
    'query_data_source',
    'Query one page of database rows using a data source ID (from retrieve_database, not the database ID), optional Notion filter and sorts. Rows can be large: set page_size (for example 10) and follow next_cursor explicitly.',
    'POST',
    'data_sources/{id}/query',
    {
      data_source_id: id,
      ...pagination,
      filter: object,
      sorts: { type: 'array', items: object, maxItems: 100 },
    },
    ['data_source_id'],
    'data_source_id',
    'read',
  ),
  operation(
    'list_comments',
    'Read one page of comments for a page or block.',
    'GET',
    'comments',
    { block_id: id, ...pagination },
    ['block_id'],
  ),
  operation(
    'list_users',
    'Read workspace user profiles allowed by the integration capabilities. Follow next_cursor explicitly.',
    'GET',
    'users',
    pagination,
  ),
  operation(
    'create_page',
    'Create a page under a shared parent page or data source. Supply Notion parent and properties objects, and optional block children.',
    'POST',
    'pages',
    { parent: object, properties: object, children, icon: object, cover: object },
    ['parent', 'properties'],
  ),
  operation(
    'update_page',
    'Update page properties, icon or cover. This does not replace body content.',
    'PATCH',
    'pages/{id}',
    {
      page_id: id,
      properties: object,
      icon: { anyOf: [object, { type: 'null' }] },
      cover: { anyOf: [object, { type: 'null' }] },
    },
    ['page_id'],
    'page_id',
  ),
  operation(
    'append_block_children',
    'Append Notion block objects to a shared page or block. Writes are never automatically retried.',
    'PATCH',
    'blocks/{id}/children',
    { block_id: id, children },
    ['block_id', 'children'],
    'block_id',
  ),
  operation(
    'update_block',
    'Update one existing block. Supply a Notion block update object in changes; its type must match the existing block.',
    'PATCH',
    'blocks/{id}',
    { block_id: id, changes: { type: 'object', minProperties: 1, additionalProperties: true } },
    ['block_id', 'changes'],
    'block_id',
  ),
  operation(
    'create_comment',
    'Add a comment to a shared page using a Notion parent object and rich_text array.',
    'POST',
    'comments',
    {
      parent: {
        type: 'object',
        properties: { page_id: id },
        required: ['page_id'],
        additionalProperties: false,
      },
      rich_text: richText,
    },
    ['parent', 'rich_text'],
  ),
];
