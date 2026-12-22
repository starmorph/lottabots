import { isRecord } from './validation.ts';

/** Read the active server's catalog, which can differ during a rolling release. */
export function parseToolCatalogIds(value: unknown): string[] {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Array.isArray(value.tools) ||
    value.tools.length > 32
  )
    throw new Error('Tool choices could not be loaded. Try again.');
  const ids = value.tools.map((tool: unknown) => {
    if (!isRecord(tool) || typeof tool.id !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(tool.id))
      throw new Error('Tool choices could not be loaded. Try again.');
    return tool.id;
  });
  if (new Set(ids).size !== ids.length)
    throw new Error('Tool choices could not be loaded. Try again.');
  return ids;
}

export function assertAvailableToolSelection(
  selected: readonly string[],
  available: readonly string[],
): void {
  if (selected.some((id) => !available.includes(id)))
    throw new Error(
      'Available tools changed. Uncheck unavailable tools or reopen settings after the update finishes.',
    );
}
