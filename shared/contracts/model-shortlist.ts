// UI policy only. Persisted models and running tasks must remain readable even
// when their IDs disappear from discovery or fall outside the shortlist.
export const maxModelChoices = 12;

// Providers do not share a general-purpose capability flag. Match whole tags
// on the model name, never a publisher or prose in a model description.
const specialty = new Set([
  'health',
  'healthcare',
  'medical',
  'med',
  'clinical',
  'biomedical',
  'medgemma',
  'finance',
  'financial',
  'legal',
  'law',
  'math',
  'science',
  'code',
  'coder',
  'coding',
  'codex',
  'devstral',
  'codestral',
  'robotics',
  'robot',
  'agentspace',
  'search',
  'research',
  'sonar',
  'browse',
  'embedding',
  'embeddings',
  'embed',
  'rerank',
  'reranker',
  'moderation',
  'guard',
  'safety',
  'shield',
  'classifier',
  'translation',
  'translate',
  'ocr',
  'audio',
  'speech',
  'voice',
  'realtime',
  'live',
  'transcribe',
  'transcription',
  'tts',
  'asr',
  'image',
  'imagen',
  'video',
  'music',
  'vision',
  'diffusion',
]);

export function generalPurposeModel(id: string): boolean {
  const slug = id.slice(id.lastIndexOf('/') + 1).toLowerCase();
  return (
    !/(?:^|[.:_-])computer[-_]use(?:[.:_-]|$)/.test(slug) &&
    !slug.split(/[.:_-]/).some((tag) => specialty.has(tag))
  );
}

// The directory already has provider creation order (numeric version order
// when unavailable). Apply qualification first so ineligible models never
// consume slots. Prefer a stable alias over a dated snapshot of the same ID.
export function modelCandidates(ids: readonly string[]): string[] {
  const families = new Map<string, string>();
  for (const id of ids) {
    if (!generalPurposeModel(id)) continue;
    const base = id.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|latest)(?=:free$|$)/, '');
    if (!families.has(base) || base === id) families.set(base, id);
  }
  return [...families.values()];
}

export function modelShortlist(ids: readonly string[]): string[] {
  return modelCandidates(ids).slice(0, maxModelChoices);
}

// Older Workflows only accept the first page. Never offer a test they cannot run.
export function testCandidates(ids: readonly string[], searchable?: boolean) {
  return searchable ? modelCandidates(ids) : modelShortlist(ids);
}
