import type { Authorization, BotRecord } from '../../shared/contracts/entities.ts';
import {
  ONBOARDING_STEPS,
  isOnboardingStepId,
  parseOnboardingSnapshot,
  type OnboardingEvidence,
  type OnboardingProgress,
  type OnboardingSnapshot,
  type OnboardingStep,
  type OnboardingStepId,
} from '../../shared/contracts/onboarding.ts';
import type { Store } from '../store.ts';
import { createHash } from 'node:crypto';
import { completionMessage } from './messages.ts';

type TaskFact = {
  id: string;
  bot_id: string;
  created_at: number;
  finished_at: number | null;
  status: string;
  attached: boolean;
  replied: boolean;
};
const inactive = new Set(['failed', 'cancelled', 'interrupted']);
const companySteps = new Set<OnboardingStepId>([
  'company-chat',
  'participants',
  'bot-collaboration',
]);
async function authorize(store: Store, scope?: Authorization) {
  if (store.tenantScoped) {
    if (!scope || scope.workspaceId !== store.workspaceId)
      throw new Error('Onboarding authorization must match its workspace');
    await store.assertMembership(scope);
  }
}
/** Reconcile enrolled personal guides on ordinary workspace sync, including while
 * another bot is selected. Offline completions are delivered on the next sync. */
export async function reconcileWorkspaceOnboarding(
  store: Store,
  scope?: Authorization,
): Promise<void> {
  await store.transaction(async () => {
    await authorize(store, scope);
    const guides = (await store.bots())
      .filter((bot) => bot.templateId === 'onboarding' && !bot.multiplayerExecution)
      .sort((a, b) => a.id.localeCompare(b.id));
    for (const guide of guides) await onboardingContext(store, guide.id, scope);
  });
}
/** Returns metadata only; newly observed completion also persists a guide message atomically. */
export async function onboardingContext(
  store: Store,
  botId: string,
  scope?: Authorization,
): Promise<OnboardingSnapshot | undefined> {
  return reconcile(store, botId, scope);
}
export async function exploreOnboarding(
  store: Store,
  botId: string,
  input: unknown,
  scope?: Authorization,
): Promise<OnboardingSnapshot> {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    !('stepId' in input) ||
    Object.keys(input).length !== 1 ||
    !isOnboardingStepId(input.stepId)
  )
    throw new Error('Choose an onboarding step to explore');
  const snapshot = await reconcile(store, botId, scope, input.stepId);
  if (!snapshot) throw new Error('Onboarding guide not found');
  return snapshot;
}
async function reconcile(
  store: Store,
  botId: string,
  scope?: Authorization,
  explored?: OnboardingStepId,
): Promise<OnboardingSnapshot | undefined> {
  return store.transaction(async () => {
    await authorize(store, scope);
    await store.query('SELECT id FROM bots WHERE id=$1 FOR UPDATE', [botId]);
    const guide = await store.bot(botId);
    if (guide.multiplayerExecution || guide.templateId !== 'onboarding') return undefined;
    const progress: OnboardingProgress = guide.onboarding ?? {
      version: 1,
      startedAt: Date.now(),
      explored: {},
      completed: {},
    };
    const before = JSON.stringify(progress);
    const bots = (await store.bots()).filter((bot) => !bot.multiplayerExecution);
    const botIds = new Set(bots.map((bot) => bot.id));
    const companions = ['personal', 'onboarding', 'bot-builder', 'public-comms'].flatMap(
      (templateId) => {
        const companion =
          templateId === 'onboarding' ? guide : bots.find((bot) => bot.templateId === templateId);
        return companion ? [{ templateId, botId: companion.id, name: companion.name }] : [];
      },
    );
    const personal = bots.find((bot) => bot.templateId === 'personal');
    const comms = bots.find((bot) => bot.templateId === 'public-comms');
    const created = bots
      .filter(
        (bot) =>
          bot.creationRequestId &&
          !['personal', 'onboarding', 'bot-builder', 'public-comms'].includes(
            bot.templateId ?? '',
          ) &&
          bot.id !== guide.id &&
          bot.createdAt !== undefined &&
          bot.createdAt >= progress.startedAt,
      )
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    const candidateBotIds = [
      ...new Set([
        ...(personal && (!progress.completed['personal-chat'] || !progress.completed['attach-file'])
          ? [personal.id]
          : []),
        ...(comms && !progress.completed['public-comms'] ? [comms.id] : []),
        ...(!progress.completed['create-bot'] ? created.map((bot) => bot.id) : []),
      ]),
    ];
    // Collapse history into the newest fact for each status/attachment combination.
    // Completed milestones need only their small ID lookup below, never a history rescan.
    const tasks = candidateBotIds.length
      ? await store.query<TaskFact>(
          `WITH eligible AS (
        SELECT t.id,t.bot_id,t.created_at,t.seq,t.json FROM tasks t
        WHERE t.bot_id=ANY($2::text[]) AND t.created_at >= $1 AND t.json->>'deletedAt' IS NULL AND t.json->>'parentId' IS NULL AND t.json->'routine' IS NULL
      ), replies AS (
        SELECT DISTINCT c.json->>'taskId' AS task_id FROM chats c JOIN eligible t ON c.bot_id=t.bot_id AND c.json->>'taskId'=t.id
        WHERE c.json->>'kind'='assistant' AND c.json->>'streamState'='complete' AND length(trim(c.json->>'content'))>0
      ), facts AS (
        SELECT t.id,t.bot_id,t.created_at,t.seq,(t.json->>'finishedAt')::bigint AS finished_at,t.json->>'status' AS status,
        jsonb_array_length(coalesce(t.json->'artifactIds','[]'::jsonb))>0 AS attached,r.task_id IS NOT NULL AS replied FROM eligible t LEFT JOIN replies r ON r.task_id=t.id
      ) SELECT * FROM (SELECT DISTINCT ON (bot_id,status,attached,replied) * FROM facts ORDER BY bot_id,status,attached,replied,created_at DESC,seq DESC) summary ORDER BY created_at DESC,seq DESC`,
          [progress.startedAt, candidateBotIds],
        )
      : [];
    const observed: Partial<Record<OnboardingStepId, OnboardingEvidence>> = {};
    const blocked = new Set<OnboardingStepId>();
    const attempted = new Map<OnboardingStepId, { at: number; active: boolean }>();
    function taskEvidence(
      id: OnboardingStepId,
      target: BotRecord | undefined,
      kind: OnboardingEvidence['kind'],
      attached = false,
    ) {
      if (!target) return;
      const relevant = tasks.filter(
        (task) => task.bot_id === target.id && (!attached || task.attached),
      );
      const success = relevant.find((task) => task.status === 'completed' && task.replied);
      if (success)
        observed[id] = {
          kind,
          at: Number(success.finished_at ?? success.created_at),
          botId: target.id,
          taskId: success.id,
        };
      else if (relevant[0]) {
        attempted.set(id, {
          at: Number(relevant[0].created_at),
          active: ['queued', 'running', 'dispatching'].includes(relevant[0].status),
        });
        if (inactive.has(relevant[0].status)) blocked.add(id);
      }
    }
    taskEvidence('personal-chat', personal, 'successful_reply');
    taskEvidence('attach-file', personal, 'attachment_reply', true);
    taskEvidence('public-comms', comms, 'successful_reply');
    if (personal && !progress.completed['save-note']) {
      const notes = await store.query<{ at: number; successful: boolean; failed: boolean }>(
        `SELECT (n.json->>'createdAt')::bigint AS at,
          n.source_task_id IS NULL OR (t.json->>'status'='completed' AND EXISTS(SELECT 1 FROM chats c WHERE c.bot_id=t.bot_id AND c.json->>'taskId'=t.id AND c.json->>'kind'='assistant' AND c.json->>'streamState'='complete' AND length(trim(c.json->>'content'))>0)) AS successful,
          t.json->>'status' IN ('failed','cancelled','interrupted') AS failed
        FROM bot_notes n LEFT JOIN tasks t ON t.id=n.source_task_id AND t.bot_id=n.bot_id AND t.created_at >= $2 AND t.json->>'deletedAt' IS NULL AND t.json->>'parentId' IS NULL AND t.json->'routine' IS NULL
        WHERE n.bot_id=$1 AND n.json->>'deletedAt' IS NULL AND (n.json->>'createdAt')::bigint >= $2 ORDER BY (n.json->>'createdAt')::bigint`,
        [personal.id, progress.startedAt],
      );
      const note = notes.find((note) => note.successful);
      if (note)
        observed['save-note'] = { kind: 'saved_note', at: Number(note.at), botId: personal.id };
      else if (notes.some((note) => note.failed)) blocked.add('save-note');
    }
    const tested = created.find((bot) =>
      tasks.some((task) => task.bot_id === bot.id && task.status === 'completed' && task.replied),
    );
    if (tested) taskEvidence('create-bot', tested, 'bot_trial');
    else if (created[0]) {
      observed['create-bot'] = {
        kind: 'bot_created',
        at: created[0].createdAt!,
        botId: created[0].id,
      };
      taskEvidence('create-bot', created[0], 'bot_trial');
    }
    if (!progress.completed.connections) {
      const connected = await connectedApp(store, scope);
      if (connected) observed.connections = connected;
    }
    const shared = await sharedFacts(store, scope, progress.startedAt);
    Object.assign(observed, shared.evidence);
    if (explored && !progress.explored[explored]) progress.explored[explored] = Date.now();
    const directoryVisit = progress.explored['company-chat'];
    if (shared.available && directoryVisit !== undefined && !observed['company-chat'])
      observed['company-chat'] = { kind: 'directory_visit', at: directoryVisit };
    const newlyCompleted: OnboardingStepId[] = [];
    for (const definition of ONBOARDING_STEPS) {
      const proof = observed[definition.id];
      if (proof && proof.kind !== 'bot_created' && !progress.completed[definition.id]) {
        progress.completed[definition.id] = proof;
        newlyCompleted.push(definition.id);
      }
    }
    for (const [id, attempt] of attempted)
      if (!progress.explored[id]) progress.explored[id] = attempt.at;
    if (!guide.onboarding || before !== JSON.stringify(progress))
      await store.saveBot({ ...guide, onboarding: progress });
    const proofTaskIds = Object.values(progress.completed).flatMap((proof) =>
      proof.taskId ? [proof.taskId] : [],
    );
    const visibleTaskIds = new Set(tasks.map((task) => task.id));
    if (proofTaskIds.length)
      for (const task of await store.query<{ id: string }>(
        "SELECT t.id FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE t.id=ANY($1::text[]) AND t.json->>'deletedAt' IS NULL AND b.json->>'deletedAt' IS NULL AND b.json->>'deletingAt' IS NULL AND b.json->'multiplayerExecution' IS NULL",
        [proofTaskIds],
      ))
        visibleTaskIds.add(task.id);
    const steps: OnboardingStep[] = ONBOARDING_STEPS.map((definition) => {
      const completion = progress.completed[definition.id];
      const proof = completion ?? observed[definition.id];
      // Historical learning survives deletion, while navigation never exposes revoked resources.
      const evidence = proof
        ? {
            kind: proof.kind,
            at: proof.at,
            ...(proof.botId && botIds.has(proof.botId) ? { botId: proof.botId } : {}),
            ...(proof.taskId && visibleTaskIds.has(proof.taskId) ? { taskId: proof.taskId } : {}),
            ...(proof.threadId && shared.threadIds.has(proof.threadId)
              ? { threadId: proof.threadId }
              : {}),
          }
        : undefined;
      const available = companySteps.has(definition.id)
        ? shared.available
        : ['personal-chat', 'attach-file', 'save-note'].includes(definition.id)
          ? !!personal
          : definition.id === 'public-comms'
            ? !!comms
            : definition.id === 'create-bot'
              ? !!created.length || bots.some((bot) => bot.templateId === 'bot-builder')
              : true;
      const status = completion
        ? 'completed'
        : blocked.has(definition.id)
          ? 'blocked'
          : progress.explored[definition.id] || proof?.kind === 'bot_created'
            ? 'explored'
            : 'not_started';
      return {
        ...definition,
        status,
        available,
        ...(!available
          ? {
              reason: companySteps.has(definition.id)
                ? 'Company collaboration is not currently available.'
                : 'Add the corresponding starter template to continue.',
            }
          : status === 'blocked'
            ? {
                reason:
                  'The latest attempt did not finish successfully. Review it before trying again.',
              }
            : !completion && attempted.has(definition.id)
              ? {
                  reason: attempted.get(definition.id)?.active
                    ? 'Your request is still running. Wait for its reply.'
                    : 'The attempt has no confirmed complete reply yet.',
                }
              : {}),
        ...(progress.explored[definition.id]
          ? { exploredAt: progress.explored[definition.id] }
          : {}),
        ...(completion ? { completedAt: completion.at } : {}),
        ...(evidence ? { evidence } : {}),
      };
    });
    const current =
      steps.find(
        (step) =>
          step.available &&
          !step.optional &&
          step.status !== 'completed' &&
          !(step.goal === 'explore' && step.status === 'explored'),
      ) ??
      steps.find(
        (step) =>
          step.available &&
          step.status !== 'completed' &&
          !(step.goal === 'explore' && step.status === 'explored'),
      );
    await authorize(store, scope);
    const snapshot = parseOnboardingSnapshot({
      version: 1,
      botId,
      startedAt: progress.startedAt,
      steps,
      currentStepId: current?.id ?? null,
      completedCount: steps.filter(
        (step) => step.goal === 'complete' && !step.optional && step.status === 'completed',
      ).length,
      totalCount: 5,
      companions,
    });
    if (newlyCompleted.length) {
      const digest = createHash('sha256')
        .update(newlyCompleted.join(','))
        .digest('hex')
        .slice(0, 16);
      await store.chat(botId, 'assistant', completionMessage(snapshot, newlyCompleted), {
        id: `onboarding:${botId}:${digest}:v1`,
      });
    }
    return snapshot;
  });
}
/** Any connected app or a linked Slack account. Connecting earlier than the guide counts too. */
async function connectedApp(
  store: Store,
  scope: Authorization | undefined,
): Promise<OnboardingEvidence | undefined> {
  // Local stores create the connections table only once Connections starts.
  if (!store.tenantScoped) {
    const [table] = await store.query<{ ready: boolean }>(
      "SELECT to_regclass('connections') IS NOT NULL AS ready",
    );
    if (!table?.ready) return undefined;
  }
  const [connection] = await store.query<{ at: string }>(
    "SELECT json->>'createdAt' AS at FROM connections WHERE json->>'status'='connected' ORDER BY (json->>'createdAt')::bigint LIMIT 1",
  );
  if (connection) return { kind: 'app_connected', at: Number(connection.at) || Date.now() };
  if (!store.tenantScoped || !scope) return undefined;
  const [slack] = await store.query<{ linked_at: string }>(
    'SELECT linked_at FROM slack_accounts WHERE workspace_id=$1 AND user_id=$2 AND authorization_version=$3',
    [scope.workspaceId, scope.userId, scope.authorizationVersion],
  );
  return slack ? { kind: 'app_connected', at: Number(slack.linked_at) } : undefined;
}
async function sharedFacts(
  store: Store,
  scope: Authorization | undefined,
  since: number,
): Promise<{
  available: boolean;
  evidence: Partial<Record<OnboardingStepId, OnboardingEvidence>>;
  threadIds: Set<string>;
}> {
  const evidence: Partial<Record<OnboardingStepId, OnboardingEvidence>> = {};
  const threadIds = new Set<string>();
  if (!store.tenantScoped || !scope) return { available: false, evidence, threadIds };
  const [company] = await store.query<{ company_id: string }>(
    `SELECT cm.company_id FROM tenant_company_memberships cm JOIN tenant_companies c ON c.id=cm.company_id WHERE cm.workspace_id=$1 AND cm.user_id=$2 AND cm.active AND c.active`,
    [scope.workspaceId, scope.userId],
  );
  if (!company) return { available: false, evidence, threadIds };
  const rows = await store.query<{
    id: string;
    source_bot_id: string | null;
    requester_workspace_id: string;
    facts: import('./shared-events.ts').OnboardingThreadFacts | null;
  }>(
    `SELECT t.id,t.json->'sourceBot'->>'id' AS source_bot_id,t.requester_workspace_id,t.json->'onboardingFacts' AS facts
    FROM multiplayer_threads t JOIN multiplayer_publications p ON p.bot_id=t.bot_id
    JOIN tenant_company_memberships oc ON oc.workspace_id=p.workspace_id AND oc.company_id=p.company_id
    JOIN tenant_users ou ON ou.id=oc.user_id JOIN tenant_workspaces ow ON ow.id=oc.workspace_id JOIN tenant_memberships om ON om.user_id=oc.user_id AND om.workspace_id=oc.workspace_id
    WHERE p.company_id=$1 AND oc.active AND ou.active AND ow.active AND om.active AND t.status IN ('open','closed') AND t.expires_at>$2
    AND p.visibility<>'private' AND (t.json->>'policyRevision')::integer=p.revision
    AND (t.workspace_id=$3 OR t.requester_workspace_id=$3 OR $3=ANY(t.participant_workspace_ids))
    AND (p.workspace_id=$3 OR (NOT EXISTS(SELECT 1 FROM multiplayer_members denied WHERE denied.bot_id=p.bot_id AND denied.user_workspace_id=$3 AND NOT denied.active) AND (p.visibility='company' OR EXISTS(SELECT 1 FROM multiplayer_members m WHERE m.bot_id=p.bot_id AND m.user_workspace_id=$3 AND m.active))))`,
    [company.company_id, Date.now(), scope.workspaceId],
  );
  for (const row of rows) {
    threadIds.add(row.id);
    if (!row.source_bot_id) {
      const reply = row.facts?.replies?.find(
        (fact) =>
          fact.workspaceId === scope.workspaceId &&
          fact.userId === scope.userId &&
          fact.startedAt >= since &&
          fact.at >= since,
      );
      if (reply && !evidence['company-chat'])
        evidence['company-chat'] = { kind: 'shared_reply', at: reply.at, threadId: row.id };
    } else if (row.requester_workspace_id === scope.workspaceId) {
      const [receipt] = await store.query<{ at: number }>(
        "SELECT (json->>'createdAt')::bigint AS at FROM multiplayer_receipts WHERE json->>'threadId'=$1 AND id=('result:' || $1 || ':' || (json->>'taskId')) AND json->>'status'='completed' AND json->>'onboardingReply'='true' AND (json->>'taskCreatedAt')::bigint >= $2 ORDER BY (json->>'createdAt')::bigint LIMIT 1",
        [row.id, since],
      );
      if (receipt && !evidence['bot-collaboration'])
        evidence['bot-collaboration'] = {
          kind: 'collaboration_result',
          at: Number(receipt.at),
          threadId: row.id,
          botId: row.source_bot_id,
        };
    }
    const addition = row.facts?.participantAdds?.find(
      (fact) =>
        fact.workspaceId === scope.workspaceId && fact.userId === scope.userId && fact.at >= since,
    );
    if (addition && !evidence.participants)
      evidence.participants = { kind: 'participants_added', at: addition.at, threadId: row.id };
  }
  return { available: true, evidence, threadIds };
}
