/** Vault identity belongs to the gateway, never a frontend, tunnel, or Workflow child. */
export function withoutVaultIdentity(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('BOT_VAULT_')));
}
