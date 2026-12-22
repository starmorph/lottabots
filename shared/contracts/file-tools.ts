import type { JsonObject } from './validation.ts';
const string = { type: 'string' },
  version = {
    type: ['string', 'null'],
    description: 'Current version from read/list; null only to create a new file.',
  };
const tool = (
  name: string,
  description: string,
  properties: JsonObject = {},
  required: string[] = [],
) => ({
  name,
  description,
  input_schema: { type: 'object', properties, required, additionalProperties: false },
});
export const FILE_TOOLS = [
  tool('list_files', 'List this bot’s durable working files. These are private to this bot.'),
  tool(
    'read_file',
    'Read a line range from a durable text file, with its current version.',
    {
      path: string,
      startLine: { type: 'integer', minimum: 1 },
      lineCount: { type: 'integer', minimum: 1, maximum: 1000 },
    },
    ['path'],
  ),
  tool(
    'search_files',
    'Find filenames and matching lines in durable text files. Literal, case-insensitive search.',
    { query: string },
    ['query'],
  ),
  tool(
    'write_file',
    'Create or replace a durable text file. Read before replacing; preserve exact content.',
    { path: string, content: string, expectedVersion: version },
    ['path', 'content', 'expectedVersion'],
  ),
  tool(
    'patch_file',
    'Replace one exact occurrence in a durable text file. Stale or ambiguous edits fail.',
    { path: string, oldText: string, newText: string, expectedVersion: string },
    ['path', 'oldText', 'newText', 'expectedVersion'],
  ),
  tool(
    'move_file',
    'Move a durable file to a new relative path without overwriting.',
    { path: string, to: string, expectedVersion: string },
    ['path', 'to', 'expectedVersion'],
  ),
  tool(
    'delete_file',
    'Delete a durable working file only when requested by the user.',
    { path: string, expectedVersion: string },
    ['path', 'expectedVersion'],
  ),
  tool(
    'import_file',
    'Copy a shared artifact into this bot’s durable working files.',
    { artifactId: string, path: string, expectedVersion: version },
    ['artifactId', 'path', 'expectedVersion'],
  ),
  tool(
    'publish_file',
    'Save an immutable artifact from a durable working file. Pass replacesArtifactId when revising existing work; this does not publish an update to a public link.',
    { path: string, name: string, replacesArtifactId: string },
    ['path'],
  ),
];
export const DRIVE_TOOLS = [
  tool(
    'publish_drive_file',
    'Attach an immutable copy of a file from the assigned drive to this chat. Supports images, documents, and other files up to 4 MB. Pass replacesArtifactId when revising an earlier artifact.',
    { path: string, replacesArtifactId: string },
    ['path'],
  ),
  tool(
    'create_drive_file',
    'Create a new UTF-8 file on the assigned drive, creating parent directories. Use projects/ for shared work. Paths start at the drive root. Existing files are preserved.',
    { path: string, content: string },
    ['path', 'content'],
  ),
  tool(
    'edit_drive_file',
    'Edit an existing drive file by replacing one unique exact passage. Read it first, then supply the original text and its replacement.',
    { path: string, oldText: string, newText: string },
    ['path', 'oldText', 'newText'],
  ),
  tool(
    'find_drive_files',
    'Find files by name anywhere on the assigned shared drive, including other bots’ folders. Omit query to discover files. Use path to narrow a large search.',
    { query: string, path: string },
  ),
  tool(
    'read_drive_file',
    'Read UTF-8 text at a path returned by find_drive_files. Pass nextOffset as offset for the next page.',
    { path: string, offset: { type: 'integer', minimum: 0 } },
    ['path'],
  ),
];
export const FILE_TOOL_NAMES = FILE_TOOLS.map((tool) => tool.name);
