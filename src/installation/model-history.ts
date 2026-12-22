import {
  currentModelCheck,
  parseDirectory,
  type ModelCheck,
} from '../../shared/contracts/model-directory.ts';
import { record } from '../../shared/contracts/validation.ts';
import type { WorkflowIdentity } from '../../shared/contracts/workflow-setup.ts';

export type CheckClient = {
  slug: string;
  api: (path: string, method?: string, body?: unknown) => Promise<Response>;
  read: (response: Response, expected?: number) => Promise<unknown>;
};

// Treat history as untrusted hints. Only the current credential-bearing worker
// can validate a receipt. Never send provider bodies or arbitrary run data.
export function readReceipt(provider: string, raw: unknown): ModelCheck | undefined {
  try {
    const check = parseDirectory({ provider, ids: [record(raw).model], checks: [raw] }).checks?.[0];
    if (check && currentModelCheck(check)) return check;
  } catch {
    /* Ignore unsigned, malformed and legacy evidence. */
  }
  return;
}

export async function recentChecks(
  client: CheckClient,
  identity: WorkflowIdentity,
  provider: string,
) {
  const query = new URLSearchParams({
    taskSlug: client.slug + '/test-provider-connection',
    workflowId: identity.workflowId,
    ownerId: identity.workspaceId,
    limit: '8',
  });
  const rows = await client.read(await client.api('task-runs?' + query.toString()));
  if (!Array.isArray(rows) || rows.length > 8) return [];
  const checks: ModelCheck[] = [];
  // Bound requests, including on installations with busy Workflows.
  for (let i = 0; i < rows.length; i += 4) {
    await Promise.all(
      rows.slice(i, i + 4).map(async (item: unknown) => {
        const run = record(record(item).taskRun);
        const { id } = run;
        if (typeof id !== 'string' || !/^trn-[a-zA-Z0-9]+$/.test(id) || run.status !== 'completed')
          return;
        try {
          const details = record(await client.read(await client.api('task-runs/' + id)));
          if (
            details.id !== id ||
            details.status !== 'completed' ||
            (details.workflowId !== undefined && details.workflowId !== identity.workflowId) ||
            !Array.isArray(details.results) ||
            details.results.length !== 1
          )
            return;
          const result = record(details.results[0]);
          if (result.status !== 'verified' || result.provider !== provider) return;
          const hints: unknown[] = Array.isArray(result.reusable)
            ? result.reusable.slice(0, 32)
            : [];
          if (result.probeVersion === 1 && result.checkedModel === record(result.receipt).model)
            hints.unshift(result.receipt);
          for (const hint of hints) {
            const check = readReceipt(provider, hint);
            if (check) checks.push(check);
          }
        } catch {
          /* A missing read must not turn into a model call. */
        }
      }),
    );
  }
  return [...new Map(checks.map((c) => [c.qualificationId, c])).values()]
    .sort((a, b) => Date.parse(b.qualifiedAt) - Date.parse(a.qualifiedAt))
    .slice(0, 32);
}
