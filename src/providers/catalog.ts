import { parseExecutionProfile } from '../../shared/contracts/execution-profile.ts';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  eligibleModels,
  parseModelCatalog,
  type ModelCatalog,
} from '../../shared/contracts/model-catalog.ts';
import {
  normalizeModelSelection,
  type ModelSelection,
} from '../../shared/contracts/model-settings.ts';
import type { ModelConfiguration } from '../../shared/contracts/entities.ts';
import { isRecord } from '../../shared/contracts/validation.ts';

export const QUALIFICATION_CASES = [
  'model-tools',
  'media-replay',
  'search',
  'computer',
  'coding',
  'recovery',
  'isolation',
] as const;
/** Deployment-owned evidence, never accepted from bot settings or worker callbacks. */
export function catalogueFromEvidence(value: unknown, now = Date.now()): ModelCatalog {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Array.isArray(value.reports) ||
    value.reports.length > 100
  )
    throw new Error('Invalid model qualification evidence');
  const models = value.reports.map((report: unknown) => {
    if (
      !isRecord(report) ||
      report.suite !== 'bot-parity-v1' ||
      report.adapterVersion !== 1 ||
      !isRecord(report.selection) ||
      typeof report.label !== 'string' ||
      typeof report.checkedAt !== 'string' ||
      !Number.isFinite(Date.parse(report.checkedAt)) ||
      Date.parse(report.checkedAt) > now ||
      !Array.isArray(report.cases)
    )
      throw new Error('Invalid or expired model qualification evidence');
    const cases = report.cases;
    if (
      cases.length !== QUALIFICATION_CASES.length ||
      !QUALIFICATION_CASES.every((name) =>
        cases.some(
          (c: unknown) =>
            isRecord(c) &&
            c.name === name &&
            c.passed === true &&
            c.kind === (['recovery', 'isolation'].includes(name) ? 'integration' : 'live') &&
            typeof c.evidenceSha256 === 'string' &&
            /^[a-f0-9]{64}$/.test(c.evidenceSha256),
        ),
      )
    )
      throw new Error('Model has not passed the complete parity suite');
    const selection = normalizeModelSelection(report.selection);
    const qualificationId = createHash('sha256').update(JSON.stringify(report)).digest('hex');
    return {
      ...selection,
      label: report.label,
      qualifiedAt: report.checkedAt,
      profile: {
        version: 1,
        adapterVersion: 1,
        tools: 'shared-v1',
        coding: 'builtin-v1',
        search: 'brave-v1',
        qualificationId,
        ...(report.upstream === undefined ? {} : { upstream: report.upstream }),
      },
    };
  });
  return parseModelCatalog({ mode: 'shared-v1', models });
}
export function loadModelCatalog(env = process.env): ModelCatalog {
  if (env.MODEL_TOOL_PROFILE === undefined || env.MODEL_TOOL_PROFILE === 'legacy')
    return { mode: 'legacy', models: [] };
  if (env.MODEL_TOOL_PROFILE !== 'shared-v1') throw new Error('Unsupported MODEL_TOOL_PROFILE');
  if (!env.MODEL_CATALOG_FILE) return { mode: 'shared-v1', models: [] };
  const bytes = readFileSync(env.MODEL_CATALOG_FILE);
  if (bytes.length > 1_000_000) throw new Error('Model catalogue exceeds limit');
  return catalogueFromEvidence(JSON.parse(bytes.toString('utf8')) as unknown);
}
export function qualifiedSelection(
  selection: ModelSelection,
  catalog: ModelCatalog,
): ModelConfiguration & ModelSelection {
  selection = normalizeModelSelection(selection);
  if (
    catalog.mode === 'legacy' &&
    selection.provider !== 'openrouter' &&
    selection.provider !== 'gemini'
  ) {
    return { ...selection, protocolVersion: 1 };
  }
  const entry = eligibleModels(selection.provider, catalog).find(
    (m) =>
      m.provider === selection.provider &&
      m.model === selection.model &&
      m.intensity === selection.intensity,
  );
  if (!entry && catalog.mode === 'legacy')
    throw Error(
      'This model requires a current tool check. Test it in Team settings → Model providers.',
    );
  if (!entry || Date.now() - Date.parse(entry.qualifiedAt) > 30 * 86400000)
    throw new Error(
      'Model is not qualified for the current tool profile. Choose a qualified model.',
    );
  return { ...selection, protocolVersion: 1, executionProfile: entry.profile };
}
/** Persisted profiles were qualified at creation. Catalogue edits affect new tasks only. */
export function assertQualifiedTask(configuration: ModelConfiguration) {
  if (!configuration.executionProfile) return;
  const profile = parseExecutionProfile(configuration.executionProfile);
  if ((configuration.provider === 'openrouter') !== !!profile.upstream)
    throw new Error('Task has an invalid qualified upstream route');
}
export function selectableCatalog(catalog: ModelCatalog, now = Date.now()): ModelCatalog {
  return {
    ...catalog,
    models: catalog.models.filter(
      (m) => now - Date.parse(m.qualifiedAt) <= 30 * 86400000 && Date.parse(m.qualifiedAt) <= now,
    ),
  };
}
