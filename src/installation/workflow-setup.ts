import { requiresCheck, type ModelDirectories } from '../../shared/contracts/model-directory.ts';
import { testCandidates } from '../../shared/contracts/model-shortlist.ts';
import { readResponseJson } from '../http/response-body.ts';
import { randomUUID } from 'node:crypto';
import { equal } from '../session.ts';
import { ownerId as workspaceId } from '../credentials/validation.ts';
import { isRecord, record } from '../../shared/contracts/validation.ts';
import { recentChecks } from './model-history.ts';
import { beginCheck, pollCheck } from './connection-check.ts';
import {
  validProviderId,
  workflowFields,
  type WorkflowSetupState,
} from '../../shared/contracts/workflow-setup.ts';
import { deploymentModel } from '../providers/configuration.ts';
import { isModelProvider, type ModelProvider } from '../../shared/contracts/model-settings.ts';

function variables(provider: ModelProvider, input: Record<string, unknown>, scoped = false) {
  const { mode, fields } = input;
  if (
    input.provider !== provider ||
    input.confirmed !== true ||
    Object.keys(input).some(
      (k) => !['mode', 'provider', 'fields', 'confirmed', 'revision'].includes(k),
    ) ||
    !isRecord(fields) ||
    (mode !== 'workload-identity' && mode !== 'existing')
  )
    return;
  const schema = mode === 'existing' ? {} : workflowFields[provider];
  if (!schema || Object.keys(schema).length !== Object.keys(fields).length) return;
  const updates: [string, string][] = [];
  for (const key of Object.keys(schema)) {
    const value = fields[key];
    if (!validProviderId(value)) return;
    updates.push([key, value]);
  }
  if (provider === 'anthropic' && mode !== 'existing')
    updates.push([scoped ? 'ANTHROPIC_AUTH_MODE' : 'MODEL_AUTH_MODE', mode]);
  return updates;
}

type Version = {
  id: string;
  workflowId: string;
  status: 'building' | 'registering' | 'ready' | 'failed';
};
function version(value: unknown, workflowId: string): Version {
  const { id, workflowId: target, status } = record(value);
  if (target !== workflowId || typeof id !== 'string' || !/^wfv-[a-z0-9]+$/.test(id)) throw Error();
  switch (status) {
    case 'created':
    case 'building':
      return { id, workflowId, status: 'building' };
    case 'registering':
    case 'ready':
      return { id, workflowId, status };
    case 'build_failed':
    case 'registration_failed':
      return { id, workflowId, status: 'failed' };
    default:
      throw Error();
  }
}

function workflowApi(env: NodeJS.ProcessEnv, request: typeof fetch) {
  const {
    RENDER_GIT_COMMIT: commit,
    RENDER_GIT_REPO_SLUG: repo,
    RENDER_API_KEY: key,
    RENDER_WORKSPACE_ID: ownerId,
    WORKFLOW_SLUG: slug,
  } = env;
  if (
    !commit ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    !repo ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
    !key ||
    !slug
  )
    return;
  const repoURL = 'https://github.com/' + repo.toLowerCase();
  // Legacy installs lack the guided bridge check, so retain their original name restriction.
  const legacyName = env.GUIDED_TEAM_SETUP === 'true' ? undefined : 'render-bots-tasks';
  async function api(path: string, method = 'GET', body?: unknown) {
    return request('https://api.render.com/v1/' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function read(response: Response, expected = 200): Promise<unknown> {
    if (response.status !== expected) {
      await response.body?.cancel();
      throw Error();
    }
    return readResponseJson(response, 524288);
  }
  async function target() {
    // Render supplies the linked slug in the Blueprint. The list API filters by display
    // name, so verify the slug locally and fail closed on ambiguous or incomplete results.
    const query = new URLSearchParams({ limit: '100' });
    if (ownerId) query.set('ownerId', ownerId);
    if (legacyName) query.set('name', legacyName);
    let workflow: Record<string, unknown> | undefined;
    const cursors = new Set<string>();
    for (;;) {
      const list = await read(await api('workflows?' + query.toString()));
      if (!Array.isArray(list) || list.length > 100) throw Error();
      for (const item of list) {
        const candidate = record(record(item).workflow);
        if (candidate.slug !== slug || (ownerId && candidate.ownerId !== ownerId)) continue;
        if (workflow || (legacyName && candidate.name !== legacyName)) throw Error();
        workflow = candidate;
      }
      if (list.length < 100) break;
      const cursor = record(list.at(-1)).cursor;
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor) || cursors.size >= 9)
        throw Error();
      cursors.add(cursor);
      query.set('cursor', cursor);
    }
    const build = record(workflow?.buildConfig);
    if (
      !workflow ||
      typeof workflow.id !== 'string' ||
      !/^wfl-[a-z0-9]+$/.test(workflow.id) ||
      workflow.autoDeployTrigger !== 'off' ||
      workflow.runCommand !== 'node src/workflows.ts' ||
      build.runtime !== 'node' ||
      (build.rootDir ?? '') !== '' ||
      build.buildCommand !==
        'npm ci --include=dev && npm run check:agent-contracts && npm run build:agent' ||
      typeof build.repo !== 'string' ||
      build.repo.replace(/\.git$/i, '').toLowerCase() !== repoURL
    )
      throw Error();
    if (env.GUIDED_TEAM_SETUP === 'true') {
      // A matching name alone cannot authorize changing or testing a Workflow.
      const bridge = record(
        await read(await api('services/' + workflow.id + '/env-vars/BRIDGE_SECRET')),
      );
      if (!env.BRIDGE_SECRET || !equal(bridge.value, env.BRIDGE_SECRET)) throw Error();
    }
    const environmentId = workflow.environmentId;
    return {
      id: workflow.id,
      owner: workflow.ownerId,
      environmentId:
        typeof environmentId === 'string' && /^evm-[a-z0-9]+$/.test(environmentId)
          ? environmentId
          : undefined,
    };
  }
  return { api, read, target, commit, slug, repo };
}

export async function discoverWorkspace(env: NodeJS.ProcessEnv, request: typeof fetch = fetch) {
  const client = workflowApi(env, request);
  if (!client || env.GUIDED_TEAM_SETUP !== 'true') throw Error('Workflow unavailable');
  return workspaceId((await client.target()).owner);
}

export function createWorkflowSetup(
  env: NodeJS.ProcessEnv,
  provider: ModelProvider,
  request: typeof fetch = fetch,
  editable = false,
) {
  const client = workflowApi(env, request);
  const ownerId = env.RENDER_WORKSPACE_ID;
  if (!client || !ownerId) return;
  const { api, read, target, commit, repo } = client;

  // This process owns the installation lock. Keep only release metadata between requests.
  const canSwitch = editable && env.GUIDED_TEAM_SETUP === 'true';
  let current: Version | undefined;
  let state: WorkflowSetupState = {
    provider,
    canSwitch,
    commit,
    slug: client.slug,
    revision: randomUUID(),
    status: 'idle',
  };
  let check: Awaited<ReturnType<typeof beginCheck>> | undefined;
  // The Blueprint places both services together. Some Workflow responses omit
  // environmentId, so offer the web service's environment as an editable hint.
  const webServiceId =
    env.GUIDED_TEAM_SETUP === 'true' &&
    env.RENDER_SERVICE_ID &&
    /^srv-[a-z0-9]+$/.test(env.RENDER_SERVICE_ID)
      ? env.RENDER_SERVICE_ID
      : undefined;
  async function suggestedEnvironment() {
    const id = webServiceId;
    if (!id) return;
    const service = record(await read(await api('services/' + id)));
    if (service.id !== id || service.ownerId !== ownerId) return;
    const candidate = service.environmentId;
    if (typeof candidate === 'string' && /^evm-[a-z0-9]{20}$/.test(candidate)) return candidate;
  }
  async function identity() {
    const linked = await target();
    if (linked.owner !== ownerId) throw Error();
    const suggestion = linked.environmentId
      ? undefined
      : await suggestedEnvironment().catch(() => undefined);
    return {
      workflowId: linked.id,
      repository: repo,
      ...(webServiceId ? { webServiceId } : {}),
      workspaceId: workspaceId(ownerId),
      environmentId: linked.environmentId,
      ...(suggestion ? { suggestedEnvironmentId: suggestion } : {}),
    };
  }
  const pending = () => ['saving', 'building', 'registering'].includes(state.status);
  return {
    get currentState() {
      return state;
    },
    get revision() {
      return state.revision;
    },
    get canEnable() {
      return (
        state.connection !== 'checking' && (state.status === 'idle' || state.status === 'ready')
      );
    },
    async status() {
      const snapshot = state;
      if (!state.identity && env.GUIDED_TEAM_SETUP === 'true') {
        const linked = await identity();
        if (state === snapshot) state = { ...state, identity: linked };
      } else if (
        snapshot.identity &&
        !snapshot.identity.environmentId &&
        !snapshot.identity.suggestedEnvironmentId &&
        !snapshot.subject &&
        !pending() &&
        !check &&
        (provider === 'openai' || provider === 'anthropic')
      ) {
        // A previous lookup may have failed before the owner granted Services read.
        const suggestion = await suggestedEnvironment().catch(() => undefined);
        if (suggestion && state === snapshot)
          state = {
            ...state,
            identity: { ...snapshot.identity, suggestedEnvironmentId: suggestion },
          };
      }
      const active = check;
      if (active) {
        const outcome = await pollCheck(client, active);
        if (check === active && outcome.connection !== 'checking') {
          check = undefined;
          // Restore only the list validated before this test. Never publish an
          // incompatible result or trust a new list returned with a failure.
          const retry =
            outcome.connection === 'incompatible' &&
            active.verifyModel &&
            active.saved?.provider === active.provider
              ? {
                  directory: active.saved,
                  failedModel: active.verifyModel,
                  ...(active.reuse
                    ? {
                        reusable: state.reusable?.filter((c) => c.model !== active.verifyModel),
                        modelIssue: 'stale' as const,
                      }
                    : {}),
                }
              : {};
          state = { ...state, ...outcome, ...retry };
        }
      }
      const previous = current;
      if (previous && state.status !== 'saving' && pending()) {
        const next = version(
          await read(await api('workflowversions/' + previous.id)),
          previous.workflowId,
        );
        if (next.id !== previous.id) throw Error();
        if (current === previous) {
          current = next;
          state = { ...state, status: next.status };
        }
      }
      return state;
    },
    invalidateProvider(target: ModelProvider) {
      if (state.target !== target) return;
      state = {
        ...state,
        revision: randomUUID(),
        directory: undefined,
        reusable: undefined,
        connection: undefined,
        failedModel: undefined,
        modelStep: undefined,
        modelIssue: undefined,
      };
    },
    canUpdate(input: Record<string, unknown>) {
      const { action, ...fields } = input;
      const next = input.provider;
      return (
        action === 'update-connection' &&
        isModelProvider(next) &&
        (canSwitch || next === provider) &&
        state.revision === input.revision &&
        !!state.identity &&
        !pending() &&
        state.connection !== 'checking' &&
        state.status !== 'uncertain' &&
        !!variables(next, fields, canSwitch)
      );
    },
    setDefault(next: ModelProvider) {
      provider = next;
      state = {
        provider,
        canSwitch,
        commit,
        slug: client.slug,
        revision: randomUUID(),
        status: 'idle',
        identity: state.identity,
      };
      current = undefined;
    },
    async select(
      input: Record<string, unknown>,
      save: (previous: ModelProvider, next: ModelProvider, workspace: string) => Promise<boolean>,
    ) {
      const next = input.provider;
      if (
        !canSwitch ||
        !isModelProvider(next) ||
        input.action !== 'select' ||
        Object.keys(input).some((k) => !['action', 'provider', 'revision'].includes(k))
      )
        return { code: 400, body: { error: 'Choose a supported provider for this installation.' } };
      if (
        input.revision !== state.revision ||
        next === provider ||
        pending() ||
        state.connection === 'checking' ||
        state.status === 'uncertain'
      )
        return {
          code: 409,
          body: { error: 'Check the current provider and release before switching.' },
        };
      const previous = state;
      state = { ...state, revision: randomUUID(), status: 'saving' };
      try {
        const model = deploymentModel({ ...env, MODEL_PROVIDER: next });
        if (!(await save(provider, next, workspaceId(ownerId)))) throw Error();
        provider = next;
        current = undefined;
        state = {
          provider,
          canSwitch,
          commit,
          slug: client.slug,
          revision: state.revision,
          status: 'idle',
          identity: previous.identity,
        };
        return { code: 200, body: state, model };
      } catch {
        state = { ...previous, revision: state.revision };
        return {
          code: 409,
          body: {
            error:
              'Could not confirm the provider change. Refresh Team setup and check the private team service.',
          },
        };
      }
    },
    async test(
      input: Record<string, unknown>,
      authorize: () => Promise<boolean>,
      saved?: ModelDirectories,
    ) {
      if (
        input.action !== 'test' ||
        (input.provider !== undefined &&
          (!isModelProvider(input.provider) || (input.provider !== provider && !canSwitch))) ||
        Object.keys(input).some(
          (k) =>
            !['action', 'provider', 'revision', 'verifyModel', 'reuseModel', 'confirmed'].includes(
              k,
            ),
        )
      )
        return { code: 400, body: { error: 'Invalid connection check.' } };
      if (
        state.revision !== input.revision ||
        state.connection === 'checking' ||
        pending() ||
        (state.status !== 'idle' && state.status !== 'ready')
      )
        return { code: 409, body: { error: 'Check the current release before testing.' } };
      const previous = state;
      const target = input.provider ?? provider;
      const reusing = input.reuseModel !== undefined;
      const model = reusing ? input.reuseModel : input.verifyModel;
      const reuse = reusing ? previous.reusable?.find((item) => item.model === model) : undefined;
      if (model !== undefined || input.confirmed !== undefined) {
        if (
          !requiresCheck(target) ||
          (reusing
            ? !reuse || input.verifyModel !== undefined || input.confirmed !== undefined
            : input.confirmed !== true) ||
          typeof model !== 'string' ||
          (previous.connection !== 'verified' && previous.connection !== 'incompatible') ||
          previous.target !== target ||
          previous.directory?.provider !== target ||
          !testCandidates(previous.directory.ids, previous.candidateSearch).includes(model)
        )
          return { code: 400, body: { error: 'Refresh the model list and confirm the test.' } };
      }
      // A paid result can finish after the dialog closed. Discovery only carries
      // published models forward as connected. Unpublished proofs stay separate.
      const last = previous.directory?.provider === target ? previous.directory : undefined;
      const prior = model === undefined ? saved?.[target] : (last ?? saved?.[target]);
      state = {
        ...state,
        target,
        revision: randomUUID(),
        connection: 'checking',
        candidateSearch: model === undefined ? undefined : previous.candidateSearch,
        reusable: model === undefined ? undefined : previous.reusable,
        failedModel: undefined,
        modelIssue: undefined,
        modelStep: undefined,
        directory: undefined,
        subject: undefined,
      };
      let submitted = false;
      try {
        const linked = await identity();
        if (
          (current && current.workflowId !== linked.workflowId) ||
          (previous.identity && previous.identity.workflowId !== linked.workflowId) ||
          !(await authorize())
        )
          throw Error();
        const hints =
          model === undefined && requiresCheck(target) && canSwitch
            ? [
                ...(prior?.checks ?? []),
                ...(last?.checks?.filter(
                  (c) => !prior?.checks?.some((p) => p.qualificationId === c.qualificationId),
                ) ?? []),
                ...(await recentChecks(client, linked, target).catch(() => [])),
              ]
            : undefined;
        if (hints && !(await authorize())) throw Error();
        submitted = true;
        check = await beginCheck(
          client,
          linked,
          target,
          prior,
          typeof model === 'string' ? model : undefined,
          reuse,
          hints,
        );
        state = { ...state, identity: linked };
        return { code: 202, body: state };
      } catch {
        state = { ...state, connection: submitted ? 'uncertain' : 'unavailable' };
        return {
          code: 502,
          body: {
            error: submitted
              ? 'Check the run in Render before testing again.'
              : 'Could not verify the linked Workflow.',
          },
        };
      }
    },
    async release(input: Record<string, unknown>, authorize: () => Promise<boolean>) {
      // An additional release only writes the selected provider's own fields.
      const additional =
        input.action === 'release-provider' &&
        canSwitch &&
        isModelProvider(input.provider) &&
        input.provider !== provider;
      const selected = additional && isModelProvider(input.provider) ? input.provider : provider;
      const fields = { ...input };
      if (additional) delete fields.action;
      const updates = variables(selected, fields, canSwitch);
      if (!updates)
        return {
          code: 400,
          body: { error: 'Check the provider and complete all required ID fields.' },
        };
      if (pending() || state.connection === 'checking' || input.revision !== state.revision)
        return {
          code: 409,
          body: { error: 'Workflow setup changed. Check its status before continuing.' },
        };
      const previous = state;
      state = {
        ...state,
        target: selected,
        directory: undefined,
        connection: undefined,
        candidateSearch: undefined,
        reusable: undefined,
        failedModel: undefined,
        modelIssue: undefined,
        modelStep: undefined,
        subject: undefined,
        revision: randomUUID(),
        status: 'saving',
      };
      let phase: 'lookup' | 'saving' | 'release' = 'lookup';
      try {
        const { id: workflowId } = await target();
        if (previous.identity && previous.identity.workflowId !== workflowId) throw Error();
        const path = 'services/' + workflowId + '/env-vars/';
        const ensureSetting = async (name: string, value: string) => {
          const response = await api(path + name);
          if (response.status === 404 && env.GUIDED_TEAM_SETUP === 'true') {
            await response.body?.cancel();
            updates.unshift([name, value]);
          } else {
            const prior = record(await read(response)).value;
            if (prior === value) return;
            if (!canSwitch || name !== 'MODEL_PROVIDER' || !isModelProvider(prior)) throw Error();
            updates.unshift([name, value]);
          }
        };
        if (!additional) await ensureSetting('MODEL_PROVIDER', provider);
        // Keep a previous provider's global mode (e.g. Anthropic API key)
        // from selecting an incompatible transport after a default change.
        if (canSwitch && selected !== 'anthropic') {
          const key = selected.toUpperCase() + '_AUTH_MODE';
          await ensureSetting(key, selected === 'openai' ? 'workload-identity' : 'api-key');
        }
        if (env.GUIDED_TEAM_SETUP === 'true')
          await ensureSetting('RENDER_WORKSPACE_ID', workspaceId(ownerId));
        for (const [name, value] of updates) {
          if (!(await authorize())) throw Error();
          phase = 'saving';
          const response = await api(path + name, 'PUT', { value });
          // Render can return the submitted value, even on an error.
          await response.body?.cancel();
          if (response.status !== 200) throw Error();
        }
        if (!(await authorize())) throw Error();
        phase = 'release';
        current = version(
          await read(await api('workflowversions', 'POST', { workflowId, commit }), 201),
          workflowId,
        );
        state = { ...state, status: current.status };
        return { code: 200, body: state };
      } catch {
        state = { ...state, status: phase === 'lookup' ? previous.status : 'uncertain' };
        const error =
          phase === 'lookup'
            ? 'Could not verify the template Workflow. Check the workspace, repository, provider, authentication mode and Render key permissions.'
            : phase === 'saving'
              ? 'Some settings may have changed. No release was requested. Check the Workflow environment before continuing.'
              : 'Release unconfirmed. Check the Render Dashboard before starting another release.';
        return { code: 502, body: { error } };
      }
    },
  };
}
