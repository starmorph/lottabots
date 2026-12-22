import { isRecord } from '../../shared/contracts/validation.ts';
import { normalizeModelSelection } from '../../shared/contracts/model-settings.ts';

/** Pin the model and routing policy after SDK serialization. Never inherit account presets. */
export function openRouterBody(body: BodyInit | null | undefined, upstream?: string): string {
  if (typeof body !== 'string') throw new Error('Invalid OpenRouter request');
  const value: unknown = JSON.parse(body);
  if (!isRecord(value)) throw new Error('Invalid OpenRouter request');
  normalizeModelSelection({ provider: 'openrouter', model: value.model });
  if (
    Array.isArray(value.tools) &&
    value.tools.some((tool) => !isRecord(tool) || tool.type !== 'function')
  )
    throw new Error('Unsupported OpenRouter native tool');
  const {
    models: _models,
    route: _route,
    plugins: _plugins,
    preset: _preset,
    previous_response_id: _previous,
    ...request
  } = value;
  return JSON.stringify({
    ...request,
    store: false,
    provider: {
      allow_fallbacks: false,
      // A pinned shared-tool route is checked with real calls. OpenRouter can
      // otherwise discard it for optional SDK hints before a tool reaches it.
      // Keep strict matching for custom reasoning effort and unpinned requests.
      require_parameters: !upstream || request.reasoning !== undefined,
      ...(upstream ? { only: [upstream] } : {}),
    },
  });
}
