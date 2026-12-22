import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { catalogueFromEvidence, QUALIFICATION_CASES } from './catalog.ts';
import { isRecord, type JsonObject } from '../../shared/contracts/validation.ts';
import { normalizeModelSelection } from '../../shared/contracts/model-settings.ts';

/** Build the deployment allowlist from operator-reviewed test artifacts, never UI input.
 * This imports evidence; it does not turn mocked transport tests into live qualification.
 */
export async function qualificationEvidence(manifestPath: string) {
  const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!isRecord(manifest) || !Array.isArray(manifest.models) || manifest.models.length > 100)
    throw new Error('Expected a qualification manifest with at most 100 models');
  const reports: JsonObject[] = [];
  for (const model of manifest.models) {
    if (
      !isRecord(model) ||
      typeof model.label !== 'string' ||
      (model.upstream !== undefined && typeof model.upstream !== 'string') ||
      !Array.isArray(model.evidence)
    )
      throw new Error('Invalid qualification candidate');
    const selection = normalizeModelSelection(model.selection);
    if (model.evidence.length !== QUALIFICATION_CASES.length)
      throw new Error('Every candidate requires the complete parity suite');
    const cases: JsonObject[] = [],
      dates: number[] = [];
    for (const path of model.evidence) {
      if (typeof path !== 'string' || !path || path.length > 1000)
        throw new Error('Invalid evidence path');
      const bytes = await readFile(resolve(dirname(manifestPath), path));
      if (bytes.length > 1_000_000) throw new Error('Evidence artifact exceeds limit');
      const result: unknown = JSON.parse(bytes.toString('utf8'));
      if (
        !isRecord(result) ||
        result.suite !== 'bot-parity-v1' ||
        result.adapterVersion !== 1 ||
        result.passed !== true ||
        typeof result.name !== 'string' ||
        !QUALIFICATION_CASES.some((name) => name === result.name) ||
        typeof result.checkedAt !== 'string' ||
        !Number.isFinite(Date.parse(result.checkedAt)) ||
        typeof result.kind !== 'string' ||
        result.kind !==
          (['recovery', 'isolation'].includes(result.name) ? 'integration' : 'live') ||
        !isRecord(result.observations) ||
        !Object.keys(result.observations).length
      )
        throw new Error('Evidence must record a passing parity case with observations');
      const actual = normalizeModelSelection(result.selection);
      if (
        actual.provider !== selection.provider ||
        actual.model !== selection.model ||
        actual.intensity !== selection.intensity ||
        result.upstream !== model.upstream
      )
        throw new Error('Evidence does not match the exact model and route');
      const date = Date.parse(result.checkedAt);
      if (date > Date.now() || Date.now() - date > 30 * 86400000)
        throw new Error('Evidence is expired or from the future');
      dates.push(date);
      cases.push({
        name: result.name,
        kind: result.kind,
        passed: true,
        evidenceSha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }
    reports.push({
      suite: 'bot-parity-v1',
      adapterVersion: 1,
      selection,
      label: model.label,
      ...(model.upstream === undefined ? {} : { upstream: model.upstream }),
      checkedAt: new Date(Math.min(...dates)).toISOString(),
      cases,
    });
  }
  const evidence = { version: 1, reports };
  catalogueFromEvidence(evidence);
  return evidence;
}
