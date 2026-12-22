import type { ConnectionFetch } from '../connections/types.ts';
import type { Authorization } from '../../shared/contracts/entities.ts';
export type IdentityContext = Authorization;
export type IdentitySession = Partial<IdentityContext> & {
  id: string;
  issuer: string;
  subject: string;
  expiresAt: number;
};
export type AuthorizeIdentity = (
  identity: {
    issuer: string;
    subject: string;
    displayName?: string;
  },
  options?: { returning: boolean; includeCompany: boolean },
) => Promise<unknown>;
export type IdentityOptions = {
  fetch?: ConnectionFetch;
  onSessionEnd?: (id: string) => void;
  now?: () => number;
  authorizeIdentity?: AuthorizeIdentity;
  maxSessions?: number;
  sweepIntervalMs?: number;
};
export type OidcOptions = IdentityOptions & {
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  allowedSubject?: string;
  secureCookies?: boolean;
  sessionTtlMs?: number;
  flowTtlMs?: number;
  maxPending?: number;
  maxSessionsPerUser?: number;
};
export type OktaOptions = IdentityOptions & { clientId?: string; userinfoTtlMs?: number };
