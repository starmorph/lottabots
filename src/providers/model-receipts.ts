import { createHmac } from 'node:crypto';
import {
  currentModelCheck,
  parseDirectory,
  type ModelCheck,
} from '../../shared/contracts/model-directory.ts';
import { record } from '../../shared/contracts/validation.ts';
import { equal } from '../session.ts';
import { probeProfile } from './compatibility.ts';
import { diagnosticTools } from './tool-diagnostics.ts';

// The signature is a model-specific qualification ID, never a credential or
// reusable auth token. Change the protocol label when the probe semantics change.
export function modelReceipts(
  bridge: string | undefined,
  workspaceId: string,
  workflowId: string,
  provider: 'gemini' | 'openrouter',
  headers: Record<string, string>,
  now: () => number = Date.now,
) {
  if (!bridge || bridge.length < 24) return;
  const profile = probeProfile();
  const signingKey = createHmac('sha256', bridge)
    .update(
      JSON.stringify([
        'bot-model-probe-v1',
        workspaceId,
        workflowId,
        provider,
        headers,
        profile,
        diagnosticTools(provider, profile),
      ]),
    )
    .digest();
  function sign(model: string, upstream: string | undefined, qualifiedAt: string): ModelCheck {
    const qualificationId = createHmac('sha256', signingKey)
      .update(JSON.stringify([model, upstream, qualifiedAt]))
      .digest('hex');
    return { model, ...(upstream ? { upstream } : {}), qualifiedAt, qualificationId };
  }
  function verify(raw: unknown) {
    try {
      const check = parseDirectory({ provider, ids: [record(raw).model], checks: [raw] })
        .checks?.[0];
      if (!check || !currentModelCheck(check, now())) return;
      const expected = sign(check.model, check.upstream, check.qualifiedAt);
      if (equal(expected.qualificationId, check.qualificationId)) return expected;
    } catch {
      /* An old or malformed receipt cannot qualify a model. */
    }
    return;
  }
  return {
    issue: (model: string, upstream?: string) =>
      sign(model, upstream, new Date(now()).toISOString()),
    verify,
    available(raw: unknown, ids: string[]) {
      const checks = new Map<string, ModelCheck>();
      if (Array.isArray(raw))
        for (const item of raw.slice(0, 544) as unknown[]) {
          const check = verify(item);
          if (!check || !ids.includes(check.model)) continue;
          const prior = checks.get(check.model);
          if (!prior || prior.qualifiedAt < check.qualifiedAt) checks.set(check.model, check);
        }
      return [...checks.values()];
    },
  };
}
