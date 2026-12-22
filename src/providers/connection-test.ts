import { MissingProviderKey } from './credentials.ts';
import { requiresCheck } from '../../shared/contracts/model-directory.ts';
import { modelCandidates } from '../../shared/contracts/model-shortlist.ts';
import { modelReceipts } from './model-receipts.ts';
import { probeModel, probeFailure, toolRoute } from './compatibility.ts';
import { discoverModels } from './model-directory.ts';
import { createModelCredentials, validateModelAuthConfig } from './credentials.ts';
import { providerEnvironment } from './configuration.ts';
import { inspectProjectedIdentity } from './identity-diagnostics.ts';
import { readIdentityToken, type CredentialOptions } from './workload-identity.ts';
import { isModelProvider } from '../../shared/contracts/model-settings.ts';
import { record } from '../../shared/contracts/validation.ts';

// Only the Workflow receives model credentials. Never return an upstream error,
// a token or raw provider response. Only validated public model IDs leave the worker.
export async function testProviderConnection(input: unknown, options: CredentialOptions = {}) {
  const { provider, nonce, workflowId, workspaceId, verifyModel, confirmed, reuse, priorChecks } =
    record(input);
  const source = options.env ?? process.env;
  if (
    !isModelProvider(provider) ||
    typeof nonce !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(nonce) ||
    typeof workflowId !== 'string' ||
    !/^wfl-[a-z0-9]+$/.test(workflowId) ||
    typeof workspaceId !== 'string' ||
    !/^tea-[a-z0-9]+$/.test(workspaceId) ||
    (source.RENDER_SERVICE_ID && source.RENDER_SERVICE_ID !== workflowId) ||
    (source.RENDER_WORKSPACE_ID && source.RENDER_WORKSPACE_ID !== workspaceId)
  )
    throw Error('Invalid connection check');
  const result = { provider, nonce };
  // A task can use any separately configured provider, independently of the team default.
  const env = providerEnvironment(provider, source);
  let mode;
  try {
    mode = validateModelAuthConfig(env).mode;
  } catch {
    return { ...result, status: 'missing' };
  }
  let subject: string | undefined;
  // Inspect and exchange the same assertion, even if the projected file rotates.
  let assertion: Promise<string> | undefined;
  const readToken = (path: string) =>
    (assertion ??= (options.readToken ?? readIdentityToken)(path));
  let credentials;
  try {
    if (mode === 'workload-identity') {
      if (provider !== 'openai' && provider !== 'anthropic') throw Error();
      const claims = await inspectProjectedIdentity({
        ...options,
        readToken,
        env,
        provider,
        expectedIssuer: 'https://oidc.render.com/' + workspaceId,
      });
      if (
        !claims.sub.startsWith('workspace:' + workspaceId + ':environment:') ||
        !claims.sub.endsWith(':service:' + workflowId) ||
        !/^workspace:tea-[a-z0-9]+:environment:(default|evm-[a-z0-9]+):service:wfl-[a-z0-9]+$/.test(
          claims.sub,
        )
      )
        return { ...result, status: 'rejected' };
      subject = claims.sub;
    }
    credentials = createModelCredentials({ ...options, env, readToken });
    const headers = await credentials.getHeaders();
    if (mode === 'api-key') {
      // A local key check alone cannot establish that the provider accepts it.
      if (provider === 'openai') throw Error();
      const endpoint = {
        anthropic: 'https://api.anthropic.com/v1/models?limit=1',
        gemini: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        openrouter: 'https://openrouter.ai/api/v1/key',
      }[provider];
      const response = await (options.fetch ?? fetch)(endpoint, {
        headers:
          provider === 'anthropic' ? { ...headers, 'anthropic-version': '2023-06-01' } : headers,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      await response.body?.cancel();
      if (!response.ok) throw Error();
    }
    // Listing models is a separate permission. Failure must not undo a successful authentication check.
    const directory = await discoverModels(provider, headers, options.fetch).catch(() => undefined);
    const receipts = requiresCheck(provider)
      ? modelReceipts(env.BRIDGE_SECRET, workspaceId, workflowId, provider, headers, options.now)
      : undefined;
    // A reuse request is read-only. Even a stale or malformed receipt must
    // never fall through to a billable probe, including on an older worker.
    if (reuse !== undefined) {
      const check = receipts?.verify(reuse);
      const stale = { ...result, status: 'incompatible', modelIssue: 'stale' };
      if (
        verifyModel !== undefined ||
        confirmed !== undefined ||
        !check ||
        !directory ||
        !modelCandidates(directory.ids).includes(check.model)
      )
        return stale;
      if (provider === 'openrouter') {
        const route = await toolRoute(check.model, headers, options.fetch).catch(() => undefined);
        if (route !== check.upstream) return stale;
      }
      return {
        ...result,
        status: 'verified',
        directory,
        checkedModel: check.model,
        probeVersion: 1,
        upstream: check.upstream,
        receipt: check,
        reused: true,
      };
    }
    if (verifyModel !== undefined) {
      if (
        !requiresCheck(provider) ||
        typeof verifyModel !== 'string' ||
        confirmed !== true ||
        !directory ||
        !modelCandidates(directory.ids).includes(verifyModel)
      )
        return { ...result, status: 'incompatible', modelIssue: 'listing' };
      try {
        const passed = await probeModel(provider, verifyModel, headers, env, options.fetch);
        return {
          ...result,
          status: 'verified',
          directory,
          ...passed,
          ...(receipts ? { receipt: receipts.issue(verifyModel, passed.upstream) } : {}),
        };
      } catch (error) {
        return { ...result, status: 'incompatible', ...probeFailure(error) };
      }
    }
    return {
      ...result,
      status: 'verified',
      subject,
      ...(directory ? { directory } : {}),
      ...(directory && requiresCheck(provider) ? { candidateSearch: true } : {}),
      ...(directory && receipts
        ? { reusable: receipts.available(priorChecks, modelCandidates(directory.ids)) }
        : {}),
    };
  } catch (error) {
    return {
      ...result,
      status: error instanceof MissingProviderKey ? 'missing' : 'rejected',
      subject,
    };
  } finally {
    credentials?.invalidate();
  }
}
