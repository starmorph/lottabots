import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Root, RootContent } from 'mdast';
import type { Artifact } from './api.ts';

const parser = unified().use(remarkParse).use(remarkGfm);
export const isPreviewImage = (artifact: Artifact): boolean =>
  ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(artifact.mime);

/** Resolve only saved files supplied by this message's task, never arbitrary app URLs. */
export function markdownArtifact(
  source: string | undefined,
  artifacts: readonly Artifact[],
): Artifact | undefined {
  if (!source) return undefined;
  for (const char of source) {
    if (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) return undefined;
  }
  const endpoint = /^\/api\/artifacts\/([a-f0-9-]+)(?:\/file)?$/.exec(source);
  if (endpoint) return artifacts.find((artifact) => artifact.id === endpoint[1]);
  // Guest paths are labels for known saved outputs, not paths to fetch from the host.
  if (
    !/^(?:sandbox:\/|\/home\/bot\/workspace\/|\/mnt\/data\/|\.?\/?outputs\/)/.test(source) &&
    /[:/\\?#]/.test(source)
  )
    return undefined;
  let filename: string;
  try {
    filename = decodeURIComponent(source.split('/').at(-1) || '');
  } catch {
    return undefined;
  }
  const matches = artifacts.filter((artifact) => artifact.name === filename);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Parse real image nodes so examples in code do not hide attachment cards. */
export function inlineArtifactImages(
  markdown: string,
  artifacts: readonly Artifact[],
): Set<string> {
  // An image or image reference must start with ![. Most transcript rows
  // have no images and should never run a second Markdown parser.
  if (!markdown.includes('![') || !artifacts.some(isPreviewImage)) return new Set();
  const root = parser.parse(markdown);
  const definitions = new Map<string, string>();
  function visit(node: Root | RootContent, callback: (node: Root | RootContent) => void) {
    callback(node);
    if ('children' in node) for (const child of node.children) visit(child, callback);
  }
  visit(root, (node) => {
    if (node.type === 'definition' && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
  });
  const ids = new Set<string>();
  visit(root, (node) => {
    const source =
      node.type === 'image'
        ? node.url
        : node.type === 'imageReference'
          ? definitions.get(node.identifier)
          : undefined;
    const artifact = markdownArtifact(source, artifacts);
    if (artifact && isPreviewImage(artifact)) ids.add(artifact.id);
  });
  return ids;
}

export function groupByTask<T extends { taskId?: string | null }>(rows: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.taskId) continue;
    const group = groups.get(row.taskId);
    if (group) group.push(row);
    else groups.set(row.taskId, [row]);
  }
  return groups;
}

/** Resolve images only from outputs of this task and this row's explicit attachments. */
export function transcriptFiles(artifacts: readonly Artifact[]) {
  const fileById = new Map(artifacts.map((file) => [file.id, file]));
  const files = groupByTask(artifacts);
  function filesForMessage(taskId: string | null | undefined, ids: readonly string[]) {
    const taskFiles = taskId ? (files.get(taskId) ?? []) : [];
    if (!ids.length) return taskFiles;
    const extras = new Set(ids);
    const result = [...taskFiles];
    for (const id of extras) {
      const file = fileById.get(id);
      if (file && (!taskId || file.taskId !== taskId)) result.push(file);
    }
    return result;
  }
  return { fileById, filesForMessage };
}
