import { catalogueFromEvidence, QUALIFICATION_CASES } from '../../src/providers/catalog.ts';
import type { ModelSelection } from '../../shared/contracts/model-settings.ts';
// Synthetic transport fixtures only. Never publish these as live qualification evidence.
export function fixtureReport(selection: ModelSelection, checkedAt = new Date().toISOString()) {
  return { suite:'bot-parity-v1', adapterVersion:1, selection, label:selection.model, checkedAt,
    ...(selection.provider==='openrouter'?{upstream:'openai'}:{}),
    cases:QUALIFICATION_CASES.map(name=>({name,passed:true,kind:['recovery','isolation'].includes(name)?'integration':'live',evidenceSha256:'a'.repeat(64)})) };
}
export function fixtureCatalog(...selections: ModelSelection[]) {
  return catalogueFromEvidence({version:1,reports:selections.map(s=>fixtureReport(s))});
}
