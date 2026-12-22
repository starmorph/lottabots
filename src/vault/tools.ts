import { text } from '../store.ts';
import { RECOVERY_PREFIX } from '../recovery/service.ts';
import type { Lab } from '../lab.ts';
import { toolInput } from '../input.ts';
import { CredentialError } from '../credentials/validation.ts';
import { botVault } from './runtime.ts';
type Context = Pick<
  Lab,
  | 'store'
  | 'credentials'
  | 'deps'
  | 'closing'
  | 'atomic'
  | 'authorizeRun'
  | 'requireTool'
  | 'authorizeTask'
  | 'session'
>;
/** Reserve in committed transactions before external broker calls. Never wrap the
 * whole operation in Lab.atomic: rollback cannot undo a provider mutation. */
export async function vaultTool(lab: Context, taskId: string, value: unknown) {
  const input = toolInput(value);
  const authorize = () =>
    lab.atomic(async () => {
      const task = await lab.authorizeRun(taskId, input);
      await lab.requireTool(task, input.name);
      if (task.sessionId) {
        if (input.epoch !== task.desktopEpoch) throw new Error('Computer control changed');
        await lab.authorizeTask(lab.session(task.sessionId), taskId, input.epoch);
      }
      return task;
    });
  const task = await authorize();
  text(input.callId, 'Tool call ID', 150);
  if (input.callId.startsWith(RECOVERY_PREFIX)) throw new Error('Reserved tool call ID');
  const vault = botVault(lab).withAuthorization(authorize);
  try {
    const result =
      input.name === 'request_secret'
        ? await vault.request(task.botId, input.args, input.callId, task)
        : await vault.tool(task, input.name, input.args, input.callId);
    await authorize();
    return result;
  } catch (error) {
    // Stale workers still fail authentication; only safe, known application
    // preconditions become model-visible tool errors. No raw provider errors.
    await authorize();
    if (
      error instanceof CredentialError &&
      [
        'invalid_request',
        'invalid_secret_request',
        'invalid_credential',
        'invalid_scheme',
        'secret_not_found',
        'interactive_only',
        'storage_only',
        'replacement_changed',
        'request_expired',
        'request_changed',
        'vault_limit',
        'vault_unavailable',
        'review_required',
      ].includes(error.code)
    )
      return { isError: true, error: { code: error.code, message: error.message } };
    throw error;
  }
}
