/** Keep legacy display-label coercion separate from authorization/schema validation. */
export function metadataText(value: unknown, limit: number): string {
  // oxlint-disable-next-line typescript/no-base-to-string -- Display-only provider labels historically accept coercible values; bound their representation before exposing it.
  return String(value).slice(0, limit);
}
