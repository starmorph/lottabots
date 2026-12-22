import { discoverCertificate } from './pin.ts';
import { request } from 'node:https';
import { isRecord } from '../../shared/contracts/validation.ts';

export type SecretContext = {
  workspaceId: string;
  botId: string;
  secretId: string;
  version: string;
};
export interface VaultCipher {
  seal(value: string, context: SecretContext): Promise<string>;
  open(ciphertext: string, context: SecretContext): Promise<Buffer>;
}
export type VaultConfig = {
  address: string;
  roleId: string;
  secretId: string;
  ca: string;
  pin?: string;
  servername: string;
};
type Transport = (path: string, body: unknown, token?: string) => Promise<unknown>;
const unavailable = () => new Error('Secret storage is unavailable.');
const key = 'bot-secrets';

/** Adapted from MARSL TransitCipher. AES-GCM derived context prevents row substitution.
 * Context is not authorization: callers must validate workspace and bot ownership first.
 * The trusted gateway is the only application with decrypt permission. */
class VaultClient {
  private config: VaultConfig;
  private token: { value: string; expiresAt: number } | null = null;
  private transport: Transport;
  constructor(config: VaultConfig, transport?: Transport) {
    const url = new URL(config.address);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      !config.roleId ||
      !config.secretId ||
      (!config.ca && (config.pin?.length ?? 0) < 32) ||
      !config.servername
    )
      throw unavailable();
    this.config = config;
    this.transport = transport ?? ((path, body, token) => this.post(path, body, token));
  }
  private async post(path: string, body: unknown, token?: string): Promise<unknown> {
    const ca =
      this.config.ca || (await discoverCertificate(this.config.address, this.config.pin ?? ''));
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? '' : JSON.stringify(body);
      const req = request(
        new URL(`/v1/${path}`, this.config.address),
        {
          method: body === undefined ? 'GET' : 'POST',
          ca,
          servername: this.config.servername,
          rejectUnauthorized: true,
          signal: AbortSignal.timeout(10000),
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            ...(token ? { 'X-Vault-Token': token } : {}),
          },
        },
        (res) => {
          if (res.statusCode === 204 && path.startsWith('providers/') && body !== undefined) {
            res.resume();
            resolve({ data: { saved: true } });
            return;
          }
          if (res.statusCode === 404 && body === undefined) {
            res.resume();
            resolve({ data: { missing: true } });
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            reject(unavailable());
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 131072) {
              res.destroy();
              reject(unavailable());
            } else chunks.push(chunk);
          });
          res.on('error', () => reject(unavailable()));
          res.on('end', () => {
            try {
              const value: unknown = JSON.parse(Buffer.concat(chunks).toString());
              resolve(value);
            } catch {
              reject(unavailable());
            }
          });
        },
      );
      req.on('error', () => reject(unavailable()));
      req.end(payload);
    });
  }
  private async login() {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;
    const result = await this.transport('auth/approle/login', {
      role_id: this.config.roleId,
      secret_id: this.config.secretId,
    });
    if (
      !isRecord(result) ||
      !isRecord(result.auth) ||
      typeof result.auth.client_token !== 'string' ||
      !result.auth.client_token ||
      typeof result.auth.lease_duration !== 'number' ||
      !Number.isFinite(result.auth.lease_duration) ||
      result.auth.lease_duration < 1
    )
      throw unavailable();
    this.token = {
      value: result.auth.client_token,
      expiresAt: Date.now() + Math.max(0, result.auth.lease_duration - 30) * 1000,
    };
    return this.token.value;
  }
  protected async call(path: string, body: unknown) {
    try {
      const result = await this.transport(path, body, await this.login());
      if (!isRecord(result) || !isRecord(result.data)) throw unavailable();
      return result.data;
    } catch {
      this.token = null;
      // Never replay an uncertain call or reflect provider bodies.
      throw unavailable();
    }
  }
}
export class TransitCipher extends VaultClient implements VaultCipher {
  private context(c: SecretContext) {
    return Buffer.from(
      JSON.stringify(['render-bots-vault-v1', c.workspaceId, c.botId, c.secretId, c.version]),
    ).toString('base64');
  }
  async seal(value: string, context: SecretContext) {
    const result = await this.call(`transit/encrypt/${key}`, {
      plaintext: Buffer.from(value).toString('base64'),
      context: this.context(context),
    });
    if (
      typeof result.ciphertext !== 'string' ||
      !/^vault:v[1-9]\d*:[A-Za-z0-9+/=]+$/.test(result.ciphertext) ||
      result.ciphertext.length > 100000
    )
      throw unavailable();
    return result.ciphertext;
  }
  async open(ciphertext: string, context: SecretContext) {
    const result = await this.call(`transit/decrypt/${key}`, {
      ciphertext,
      context: this.context(context),
    });
    if (
      typeof result.plaintext !== 'string' ||
      result.plaintext.length > 90000 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(result.plaintext)
    )
      throw unavailable();
    return Buffer.from(result.plaintext, 'base64');
  }
}
export function configuredVault(env: NodeJS.ProcessEnv = process.env): VaultCipher | null {
  if (env.BOT_VAULT_ENABLED !== 'true') return null;
  const address =
    env.BOT_VAULT_ADDRESS || (env.BOT_VAULT_HOST ? `https://${env.BOT_VAULT_HOST}:8200` : '');
  // Render can start a dependent service before the private hostname is
  // assigned. It redeploys when the host resolves. Until then all secret
  // operations stay disabled, just as on an installation without a vault.
  if (!address && env.RENDER === 'true' && env.BOT_VAULT_TLS_PIN) return null;
  return new TransitCipher({
    address,
    roleId: 'render-bots-gateway',
    secretId: env.BOT_VAULT_SECRET_ID || '',
    pin: env.BOT_VAULT_TLS_PIN,
    ca: env.BOT_VAULT_TLS_CA_PEM || '',
    servername: 'render-bots-vault',
  });
}

type Provider = 'gemini' | 'openrouter';
function validKey(key: unknown): key is string {
  return typeof key === 'string' && /^[!-~]{16,1024}$/.test(key);
}
class ProviderVault extends VaultClient {
  async save(provider: Provider, key: unknown) {
    if (!validKey(key)) throw unavailable();
    const result = await this.call('providers/' + provider, { key });
    if (result.saved !== true) throw unavailable();
  }
  async read(provider: Provider) {
    const result = await this.call('providers/' + provider, undefined);
    if (result.missing === true) return;
    if (!validKey(result.key)) throw unavailable();
    return result.key;
  }
}
export function providerVault(role: 'worker' | 'gateway', env = process.env) {
  const secretId = role === 'worker' ? env.BOT_VAULT_WORKER_SECRET_ID : env.BOT_VAULT_SECRET_ID;
  if (!secretId || !env.BOT_VAULT_TLS_PIN || !env.BOT_VAULT_HOST) return null;
  return new ProviderVault({
    address: 'https://' + env.BOT_VAULT_HOST + ':8200',
    secretId,
    roleId: 'render-bots-' + role,
    ca: '',
    pin: env.BOT_VAULT_TLS_PIN,
    servername: 'render-bots-vault',
  });
}
