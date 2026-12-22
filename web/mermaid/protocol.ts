export const maximumDiagramLength = 50_000;
export type DiagramRequest = {
  type: 'render-mermaid';
  id: string;
  source: string;
  dark: boolean;
};
export type DiagramResponse = {
  type: 'mermaid-result';
  id: string;
  height: number;
  failed: boolean;
};
export function isDiagramRequest(value: unknown): value is DiagramRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'render-mermaid' &&
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.length <= 100 &&
    'source' in value &&
    typeof value.source === 'string' &&
    'dark' in value &&
    typeof value.dark === 'boolean'
  );
}
export function isDiagramResponse(value: unknown): value is DiagramResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'mermaid-result' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'height' in value &&
    typeof value.height === 'number' &&
    Number.isFinite(value.height) &&
    value.height >= 40 &&
    value.height <= 1200 &&
    'failed' in value &&
    typeof value.failed === 'boolean'
  );
}
export function isMermaidLanguage(language: string): boolean {
  return language.trim().split(/\s+/)[0]?.toLowerCase() === 'mermaid';
}
