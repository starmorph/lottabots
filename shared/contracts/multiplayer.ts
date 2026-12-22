import type { AvatarRecipe } from './avatar.ts';
import type { ModelSelection } from './model-settings.ts';
import type { CoreToolId } from './tool-capability.ts';

/** Company membership is administrator/verified-SSO assigned, never inferred from email. */
export type MultiplayerPerson = { id: string; label: string; photoUrl?: string };
export type MultiplayerCompany = { id: string; name: string };
export type MultiplayerVisibility = 'private' | 'invited' | 'company';
export type MultiplayerAccess = 'owner' | 'chat' | 'request' | 'none';
export type MultiplayerPolicy = {
  visibility: MultiplayerVisibility;
  access: 'chat' | 'request';
  description: string;
  sharedInstructions: string;
  guestTools: CoreToolId[];
  outgoing: 'off' | 'own' | 'selected' | 'company';
  allowedBotIds: string[];
  incoming: boolean;
};
export type MultiplayerBot = {
  id: string;
  name: string;
  avatar?: AvatarRecipe;
  modelSelection?: ModelSelection | null;
  owner: MultiplayerPerson;
  company: MultiplayerCompany;
  visibility: MultiplayerVisibility;
  access: MultiplayerAccess;
  description: string;
  policyRevision: number;
  joined: boolean;
  ownerCanView: true;
  acceptsBotRequests: boolean;
};
export type MultiplayerMember = {
  user: MultiplayerPerson;
  access: 'chat' | 'request';
  joinedAt: number;
};
export type MultiplayerInvitation = {
  id: string;
  bot: MultiplayerBot;
  invitee: MultiplayerPerson;
  invitedBy: MultiplayerPerson;
  access: 'chat' | 'request';
  status: 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';
  createdAt: number;
  expiresAt: number;
};
export type MultiplayerThreadStatus =
  | 'draft'
  | 'pending'
  | 'open'
  | 'declined'
  | 'closed'
  | 'revoked'
  | 'expired';
export type MultiplayerThreadSummary = {
  id: string;
  bot: MultiplayerBot;
  title: string;
  requester: MultiplayerPerson;
  participants: MultiplayerPerson[];
  sourceBot?: { id: string; name: string };
  status: MultiplayerThreadStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  lastMessage: string;
  ownerCanView: true;
  canApprove: boolean;
  canSend: boolean;
  canCancel: boolean;
  canManageParticipants: boolean;
  /** Viewer-specific: archived conversations leave the sidebar but stay reachable. */
  archived: boolean;
};
export type MultiplayerMessage = {
  id: string;
  kind: 'user' | 'bot' | 'system';
  content: string;
  createdAt: number;
  author: MultiplayerPerson | null;
  artifactIds: string[];
  taskId?: string;
};
export type MultiplayerArtifact = {
  id: string;
  name: string;
  mime: string;
  size: number;
  url: string;
};
export type MultiplayerTask = {
  id: string;
  status: string;
  error?: string;
  createdAt: number;
  finishedAt?: number | null;
};
export type MultiplayerThread = MultiplayerThreadSummary & {
  messages: MultiplayerMessage[];
  artifacts: MultiplayerArtifact[];
  tasks: MultiplayerTask[];
};
export type MultiplayerBotSettings = {
  bot: MultiplayerBot;
  policy: MultiplayerPolicy;
  members: MultiplayerMember[];
  invitations: MultiplayerInvitation[];
};
export type MultiplayerState = {
  enabled: boolean;
  reason?: string;
  company: MultiplayerCompany | null;
  currentUser: MultiplayerPerson | null;
  ownedBots: MultiplayerBot[];
  joinedBots: MultiplayerBot[];
  invitations: MultiplayerInvitation[];
  threads: MultiplayerThreadSummary[];
};
export type MultiplayerDirectory = { bots: MultiplayerBot[] };
export type MultiplayerPeople = { people: MultiplayerPerson[] };
export type MultiplayerPolicyInput = {
  expectedRevision: number;
  policy: MultiplayerPolicy;
};
export type MultiplayerThreadInput = {
  requestId: string;
  prompt: string;
  title?: string;
  artifactIds?: string[];
  sourceBotId?: string;
};
export type MultiplayerMessageInput = {
  requestId: string;
  prompt: string;
  artifactIds?: string[];
};
export type MultiplayerArchiveInput = { archived: boolean };
export type MultiplayerReviewInput = {
  requestId: string;
  action: 'send' | 'approve' | 'decline';
  prompt?: string;
  artifactIds?: string[];
};
export const DEFAULT_MULTIPLAYER_POLICY: Readonly<MultiplayerPolicy> = Object.freeze({
  visibility: 'private',
  access: 'request',
  description: '',
  sharedInstructions: '',
  guestTools: [],
  outgoing: 'off',
  allowedBotIds: [],
  incoming: false,
});
export const MULTIPLAYER_GUEST_TOOLS: readonly CoreToolId[] = Object.freeze([
  'documents',
  'web_read',
  'files',
  'web_search',
  'computer',
  'skills_install',
  'skills_run',
  'coding',
]);
export function multiplayerBadge(bot: MultiplayerBot | undefined): boolean {
  return !!bot && bot.visibility !== 'private';
}
