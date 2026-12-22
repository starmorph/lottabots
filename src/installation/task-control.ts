import { keySubmission } from './key-submission.ts';
import { requiresCheck, type ModelDirectory } from '../../shared/contracts/model-directory.ts';
import { providerVault, configuredVault } from '../vault/cipher.ts';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Authorization } from '../tenancy/capability.ts';
import { tenantContext } from '../tenancy/capability.ts';
import { data, json } from '../http/primitives.ts';
import { record } from '../../shared/contracts/validation.ts';
import type { TeamClient } from './client.ts';
import { publicModelId } from '../../shared/contracts/model-directory.ts';
import { finishConnectionUpdate } from './connection-update.ts';
import type { WorkflowSetupState } from '../../shared/contracts/workflow-setup.ts';
import { isModelProvider, normalizeModelSelection } from '../../shared/contracts/model-settings.ts';
import { deploymentSettings } from './deployment.ts';
import { loadModelCatalog, qualifiedSelection } from '../providers/catalog.ts';
import type { RuntimeConfig, WorkspaceApp } from '../runtime-types.ts';

async function readEnabled(service: TeamClient) {
  const result = await service({ action: 'read-tasks' });
  if (typeof result.enabled !== 'boolean')
    throw Error('Update the private team service for task controls');
  return result.enabled;
}

async function busy(apps: Iterable<WorkspaceApp>) {
  for (const { lab } of apps) {
    if (
      lab.starting.size ||
      lab.stopping.size ||
      lab.driveRequests.busy ||
      [...lab.sessions.values()].some((session) => !session.stopped)
    )
      return true;
    const active = await lab.store.transaction(() =>
      lab.store.query(
        "SELECT 1 FROM tasks WHERE json->>'status' IN ('queued','dispatching','running','waiting') LIMIT 1",
      ),
    );
    if (active.length) return true;
  }
  return false;
}

// Only the coordinator holding the Postgres ownership lock constructs this control.
// Load after lock acquisition so a replacement sees the previous owner's last write.
export async function teamTaskControl(
  service: TeamClient,
  workspaces: () => Iterable<WorkspaceApp>,
  config: Pick<RuntimeConfig, 'modelProvider' | 'model' | 'modelDirectory' | 'modelDirectories'>,
  setup?: RuntimeConfig['workflowSetup'],
) {
  const catalog = loadModelCatalog();
  const currentCatalog = (directory?: ModelDirectory) => ({
    ...catalog,
    directory: config.modelDirectory,
    directories: {
      ...config.modelDirectories,
      ...(directory ? { [directory.provider]: directory } : {}),
    },
  });
  const submissions = keySubmission();
  const vault = providerVault('gateway');
  let vaultReady = false;
  let nextProbe = 0;
  let probing: Promise<void> | undefined;
  async function checkVault() {
    if (!vault || process.env.RENDER !== 'true') return;
    if (probing) return probing;
    if (Date.now() < nextProbe) return;
    probing = (async () => {
      vaultReady = false;
      try {
        const cipher = configuredVault();
        if (!cipher) return;
        const ctx = {
          workspaceId: 'installation',
          botId: 'diagnostic',
          secretId: 'health',
          version: randomUUID(),
        };
        const sample = randomUUID();
        const result = await cipher.open(await cipher.seal(sample, ctx), ctx);
        vaultReady = result.toString() === sample;
        result.fill(0);
      } catch {
        console.warn('Provider vault unavailable. Check the private vault service.');
      } finally {
        nextProbe = Date.now() + (vaultReady ? 60000 : 5000);
      }
    })();
    try {
      await probing;
    } finally {
      probing = undefined;
    }
  }
  // An unavailable vault must not hold up the coordinator ownership lock.
  void checkVault();
  let enabled = await readEnabled(service);
  function setEnabled(next: boolean) {
    if (enabled === next) return;
    enabled = next;
    for (const { lab } of workspaces()) lab.store.changes.publish('access');
  }
  function publishDirectory(directory: RuntimeConfig['modelDirectory']) {
    if (directory)
      config.modelDirectories = { ...config.modelDirectories, [directory.provider]: directory };
    if (!directory || directory.provider === config.modelProvider)
      config.modelDirectory = directory;
    for (const { lab } of workspaces()) {
      lab.store.modelCatalog.directory = config.modelDirectory;
      lab.store.modelCatalog.directories = config.modelDirectories;
    }
  }
  function applyChoice(choice: ReturnType<typeof deploymentSettings>) {
    const model = normalizeModelSelection({ provider: choice.provider, model: choice.model });
    config.model = model.model;
    publishDirectory(choice.directory);
    for (const { lab } of workspaces()) lab.store.defaultModel = model;
  }
  let maintenance: WorkflowSetupState['maintenance'];
  const visibleState = (state: WorkflowSetupState) => ({
    ...state,
    maintenance,
    ...(vaultReady ? { providerVault: 2 } : {}),
    defaultModel: publicModelId(state.provider, config.model),
  });
  let changing = false,
    publishing = false;
  return {
    get enabled() {
      return enabled;
    },
    get canDispatch() {
      return enabled && !changing;
    },
    async workflow(
      req: IncomingMessage,
      res: ServerResponse,
      session: Authorization,
      isReady: () => boolean,
    ) {
      res.setHeader('Cache-Control', 'no-store');
      const scope = tenantContext(session);
      const authorize = async () =>
        (await service({ action: 'authorize-tasks', scope })).owner === true && isReady();
      if (!req.headers['x-render-bots-session'] || !(await authorize()))
        return json(res, 403, { error: 'Only the installation owner can manage the Workflow.' });
      if (req.method === 'GET') {
        try {
          await checkVault();
          const state = await setup?.status();
          if (
            enabled &&
            state?.connection === 'verified' &&
            state.directory &&
            state.directory.provider !== 'gemini' &&
            state.directory.provider !== 'openrouter' &&
            state.directory.provider === config.modelProvider &&
            state === setup?.currentState
          )
            publishDirectory(state.directory);
          return json(res, 200, state ? visibleState(state) : null);
        } catch {
          return json(res, 502, {
            error: 'Could not check the Workflow. Check its status in Render.',
          });
        }
      }
      if (req.method !== 'POST' || !setup)
        return json(res, 403, { error: 'Workflow setup is unavailable.' });
      const input = record(await data(req, 16384).catch(() => null));
      // A verified, revision-bound worker result is the only source of new model IDs.
      if (publishing)
        return json(res, 409, { error: 'Wait for the provider list to finish saving.' });
      if (changing) return json(res, 409, { error: 'Another team change is in progress.' });
      if (input.action === 'provider-key-challenge' || input.action === 'save-provider-key') {
        await checkVault();
        const { provider, encrypted } = input;
        const sessionId = req.headers['x-render-bots-session'];
        const revision = setup.currentState.revision;
        const issue = input.action === 'provider-key-challenge';
        if (
          typeof sessionId !== 'string' ||
          !sessionId ||
          !vaultReady ||
          !vault ||
          !requiresCheck(provider) ||
          input.revision !== setup.currentState.revision ||
          (!issue && input.confirmed !== true) ||
          setup.currentState.connection === 'checking' ||
          Object.keys(input).some(
            (k) =>
              !(
                issue
                  ? ['action', 'provider', 'revision']
                  : ['action', 'provider', 'encrypted', 'confirmed', 'revision']
              ).includes(k),
          )
        )
          return json(res, 409, {
            error: 'The app couldn’t start a secure save. Refresh Team settings and try again.',
          });
        publishing = true;
        try {
          if (!(await authorize())) return json(res, 403, { error: 'Owner access required.' });
          if (issue)
            return json(res, 200, await submissions.issue(scope, sessionId, provider, revision));
          const key = await submissions
            .open(scope, sessionId, provider, revision, encrypted)
            .catch(() => null);
          if (!key)
            return json(res, 400, { error: 'This secure form expired. Enter the key again.' });
          setup.invalidateProvider(provider);
          await vault.save(provider, key);
          return json(res, 200, visibleState(setup.currentState));
        } catch {
          vaultReady = false;
          nextProbe = 0;
          return json(res, 502, {
            error: 'Could not confirm the save. Check the connection before trying again.',
          });
        } finally {
          publishing = false;
        }
      }
      if (input.action === 'change-default') {
        const { provider, model, revision } = input;
        const state = setup.currentState;
        if (
          !enabled ||
          !state.canSwitch ||
          !state.identity ||
          !setup.canEnable ||
          state.provider !== config.modelProvider ||
          !isModelProvider(provider) ||
          typeof model !== 'string' ||
          revision !== state.revision ||
          input.previousModel !== config.model
        )
          return json(res, 409, {
            error: 'Your team settings changed. Refresh and choose a model again.',
          });
        const directory =
          config.modelDirectories?.[provider] ??
          (config.modelDirectory?.provider === provider ? config.modelDirectory : undefined);
        if (!directory?.ids.includes(model))
          return json(res, 400, { error: 'Refresh this provider and choose an available model.' });
        const workspaceId = state.identity.workspaceId;
        const choice = deploymentSettings({ provider, model, workspaceId, directory });
        publishing = true;
        try {
          qualifiedSelection(normalizeModelSelection({ provider, model }), currentCatalog());
          if (!(await authorize())) return json(res, 403, { error: 'Owner session required.' });
          const saved = await service({
            action: 'change-default',
            scope,
            current: { workspaceId, provider: state.provider },
            previousModel: config.model,
            deployment: choice,
          });
          if (saved.owner !== true || saved.provider !== provider || saved.model !== model)
            throw Error();
          setup.setDefault(provider);
          config.modelProvider = provider;
          applyChoice(choice);
          for (const { lab } of workspaces()) lab.store.changes.publish('access');
          return json(res, 200, visibleState(setup.currentState));
        } catch {
          return json(res, 409, {
            error:
              'Could not confirm the default. Check the provider and refresh your team settings.',
          });
        } finally {
          publishing = false;
        }
      }
      if (input.action === 'update-connection') {
        const state = setup.currentState;
        if (
          !enabled ||
          !state.identity ||
          state.provider !== config.modelProvider ||
          !setup.canUpdate(input)
        )
          return json(res, 409, {
            error: 'Check the IDs and refresh the connection before updating.',
          });
        const workspaceId = state.identity.workspaceId;
        changing = true;
        let accepted = false;
        try {
          if (await busy(workspaces()))
            return json(res, 409, {
              error:
                'Finish or cancel running tasks and stop active sandboxes before updating. No settings have changed.',
            });
          if (!(await authorize())) return json(res, 403, { error: 'Owner session required.' });
          // A restart in the middle of a release must leave execution off.
          const paused = await service({ action: 'set-tasks', scope, enabled: false });
          if (paused.owner !== true || paused.enabled !== false) throw Error();
          setEnabled(false);
          maintenance = 'updating';
          const payload = { ...input };
          delete payload.action;
          if (input.provider !== state.provider) payload.action = 'release-provider';
          const release = await setup.release(payload, authorize);
          if (release.code !== 200) {
            maintenance = 'failed';
            return json(res, release.code, release.body);
          }
          accepted = true;
          void finishConnectionUpdate(setup, setup.currentState, authorize, async (directory) => {
            const saved = await service({
              action: 'save-directory',
              scope,
              current: { workspaceId, provider: state.provider },
              directory,
            });
            if (
              saved.owner !== true ||
              saved.provider !== directory.provider ||
              !(await authorize())
            )
              throw Error();
            publishDirectory(directory);
            maintenance = 'restoring';
            const restored = await service({ action: 'set-tasks', scope, enabled: true });
            if (restored.owner !== true || restored.enabled !== true) throw Error();
            setEnabled(true);
            maintenance = 'complete';
          })
            .catch(async () => {
              maintenance = 'failed';
              if (isReady()) setEnabled(await readEnabled(service).catch(() => false));
            })
            .finally(() => {
              changing = false;
            });
          return json(res, 202, visibleState(setup.currentState));
        } catch {
          maintenance = 'failed';
          setEnabled(await readEnabled(service).catch(() => false));
          return json(res, 503, {
            error: 'Could not confirm this update. Check your Workflow in Render.',
          });
        } finally {
          if (!accepted) changing = false;
        }
      }
      maintenance = undefined;
      if (input.action === 'publish-provider') {
        const state = setup.currentState;
        const directory = state.directory;
        if (
          changing ||
          !state.canSwitch ||
          !state.identity ||
          state.connection !== 'verified' ||
          !directory ||
          (directory.provider === config.modelProvider && !enabled) ||
          state.target !== directory.provider ||
          input.provider !== directory.provider ||
          input.revision !== state.revision ||
          config.modelProvider !== state.provider ||
          Object.keys(input).some((k) => !['action', 'provider', 'revision'].includes(k))
        )
          return json(res, 409, { error: 'Test this provider again before adding it.' });
        publishing = true;
        try {
          const saved = await service({
            action: 'save-directory',
            scope,
            current: { workspaceId: state.identity.workspaceId, provider: state.provider },
            directory,
          });
          if (saved.owner !== true || saved.provider !== directory.provider) throw Error();
          publishDirectory(directory);
          return json(res, 200, state);
        } catch {
          return json(res, 503, {
            error: 'Could not confirm the provider was saved. Check the private team service.',
          });
        } finally {
          publishing = false;
        }
      }
      // A read-only check can refresh the menu without stopping bots or changing the default.
      if (enabled && !changing && input.action === 'test') {
        const result = await setup.test(input, authorize, config.modelDirectories);
        return json(res, result.code, result.body);
      }
      if (enabled)
        return json(res, 409, { error: 'Turn off bot tasks and wait for pending changes first.' });
      changing = true;
      try {
        if (input.action === 'select') {
          const result = await setup.select(input, async (previous, next, workspaceId) => {
            if (!isReady() || previous !== config.modelProvider) return false;
            try {
              const saved = await service({
                action: 'set-provider',
                scope,
                current: { provider: previous, workspaceId },
                provider: next,
              });
              return saved.owner === true && saved.provider === next;
            } catch {
              // Reconcile a lost acknowledgement with one read. Never repeat the write.
              const status = await service({ action: 'status' });
              const actual = record(status.deployment);
              return actual.workspaceId === workspaceId && actual.provider === next;
            }
          });
          if (result.model) {
            if (config.modelDirectory) publishDirectory(config.modelDirectory);
            publishDirectory(undefined);
            config.modelProvider = result.model.provider;
            config.model = result.model.model;
            for (const { lab } of workspaces()) {
              lab.store.defaultModel = result.model;
              lab.store.changes.publish('access');
            }
          }
          return json(res, result.code, result.body);
        }
        const result =
          input.action === 'test'
            ? await setup.test(input, authorize, config.modelDirectories)
            : await setup.release(input, authorize);
        return json(res, result.code, result.body);
      } finally {
        changing = false;
      }
    },
    async update(req: IncomingMessage, res: ServerResponse, session: Authorization) {
      if (req.method !== 'POST' || !req.headers['x-render-bots-session'])
        return json(res, 403, { error: 'Current session required' });
      const input = record(await data(req, 1024));
      const next = input.enabled;
      if (typeof next !== 'boolean' || (next && input.confirmed !== true))
        return json(res, 400, { error: 'Confirm Workflow readiness and usage charges first.' });
      const scope = tenantContext(session);
      const denied = () =>
        json(res, 403, { error: 'Only the installation owner can change bot tasks.' });
      if ((await service({ action: 'authorize-tasks', scope })).owner !== true) return denied();
      if (changing || publishing)
        return json(res, 409, { error: 'Another change is in progress. Refresh the team.' });
      if (enabled === next) return json(res, 200, { enabled });
      if (next && setup && !setup.canEnable)
        return json(res, 409, {
          error: 'Wait for a successful Workflow release before enabling bot tasks.',
        });
      let choice: ReturnType<typeof deploymentSettings> | undefined;
      const state = setup?.currentState;
      if (next && state?.canSwitch) {
        try {
          if (
            !state.identity ||
            state.provider !== config.modelProvider ||
            input.revision !== state.revision
          )
            throw Error();
          choice = deploymentSettings({
            workspaceId: state.identity.workspaceId,
            provider: state.provider,
            model: input.model,
            directory: (state.directory?.provider === state.provider
              ? state.directory
              : config.modelDirectories?.[state.provider]) ?? {
              provider: state.provider,
              ids: [input.model],
            },
          });
        } catch {
          return json(res, 409, {
            error: 'Choose a model from the current provider and confirm again.',
          });
        }
      }
      if (next) {
        try {
          qualifiedSelection(
            normalizeModelSelection({
              provider: config.modelProvider,
              model: choice?.model ?? config.model,
            }),
            currentCatalog(choice?.directory),
          );
        } catch {
          return json(res, 409, {
            error:
              'Test your default model in Team settings → Model providers before enabling bots.',
          });
        }
      }
      changing = true;
      try {
        // Fence new dispatches while checking that no worker needs the callback routes.
        if (!next && enabled && (await busy(workspaces())))
          return json(res, 409, {
            error:
              'Finish or cancel outstanding tasks and stop active sandboxes before turning tasks off.',
          });
        const result = choice
          ? await service({ action: 'enable-model', scope, deployment: choice })
          : await service({ action: 'set-tasks', scope, enabled: next });
        if (result.owner !== true) return denied();
        if (result.enabled !== next) throw Error('Task setting not confirmed');
        if (choice) applyChoice(choice);
        maintenance = undefined;
        setEnabled(next);
        return json(res, 200, { enabled });
      } catch {
        // A lost response can follow a commit. Never repeat the write.
        try {
          const actual = await readEnabled(service);
          if (actual && choice) {
            const stored = deploymentSettings((await service({ action: 'status' })).deployment);
            if (
              stored.provider !== choice.provider ||
              stored.model !== choice.model ||
              stored.workspaceId !== choice.workspaceId
            )
              throw Error();
            applyChoice(stored);
          }
          setEnabled(actual);
        } catch {
          setEnabled(false);
        }
        return json(res, 503, {
          error: 'Could not confirm the change. Refresh Team setup before trying again.',
        });
      } finally {
        changing = false;
      }
    },
  };
}
