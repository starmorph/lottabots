/** Only public metadata crosses the browser/worker boundary. Values are write-only. */
export type CredentialMetadata = {
  id: string;
  domain: string;
  enabled: boolean;
  methods: string[];
  paths: string[];
  injection: { type: 'header'; name: string; template?: string };
};
export type BotCredentialState = {
  configured: boolean;
  workspaceId?: string;
  groupId?: string;
  groupName?: string;
  available?: boolean;
  status: 'unconfigured' | 'ready' | 'pending' | 'unknown';
  credentials: CredentialMetadata[];
  message?: string;
};
export type BotSandboxBinding = {
  botId: string;
  ownerId: string;
  groupName: string;
  groupId: string | null;
  status: 'pending' | 'ready' | 'unknown';
  operation: string | null;
  /** An explicit fresh base avoids restoring another group's image/profile. */
  source: 'base';
};

/** Fixed public schemes only; arbitrary header literals could contain secrets. */
export const HEADER_SCHEMES = ['raw', 'bearer', 'client-id', 'basic', 'token'] as const;
export function headerTemplate(scheme: unknown): string {
  switch (scheme) {
    case 'raw':
      return '${SECRET}';
    case 'bearer':
      return 'Bearer ${SECRET}';
    case 'client-id':
      return 'Client-ID ${SECRET}';
    case 'basic':
      return 'Basic ${SECRET}';
    case 'token':
      return 'token ${SECRET}';
    default:
      throw new Error('Choose a supported HTTP authentication scheme.');
  }
}
export function headerScheme(template?: string) {
  return (
    HEADER_SCHEMES.find((scheme) => headerTemplate(scheme) === (template ?? '${SECRET}')) ?? 'raw'
  );
}
