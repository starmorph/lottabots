import type { Lab } from '../lab.ts';
import { configuredVault } from './cipher.ts';
import { BotVault } from './service.ts';
type Context = Pick<Lab, 'store' | 'credentials' | 'deps' | 'closing'>;
const instances = new WeakMap<Context, BotVault>();
/** Gateway-only composition. No vault identity is passed to a Workflow or sandbox. */
export function botVault(lab: Context): BotVault {
  let vault = instances.get(lab);
  if (!vault) {
    vault = new BotVault(lab.store, {
      cipher: lab.deps.vaultCipher === undefined ? configuredVault() : lab.deps.vaultCipher,
      broker: lab.credentials,
      authorize: async () => {
        await lab.deps.assertMembership?.();
        if (lab.closing) throw new Error('App is stopping');
      },
    });
    instances.set(lab, vault);
  }
  return vault;
}
