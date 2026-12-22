import { personPhotoUrl } from '../../../shared/contracts/person-photo.ts';
import { normalizeAvatar } from '../../../shared/contracts/avatar.ts';
import { normalizeModelSelection } from '../../../shared/contracts/model-settings.ts';
import { MULTIPLAYER_GUEST_TOOLS } from '../../../shared/contracts/multiplayer.ts';
import type {
  MultiplayerArtifact,
  MultiplayerBot,
  MultiplayerBotSettings,
  MultiplayerCompany,
  MultiplayerDirectory,
  MultiplayerInvitation,
  MultiplayerMember,
  MultiplayerMessage,
  MultiplayerPeople,
  MultiplayerPerson,
  MultiplayerPolicy,
  MultiplayerState,
  MultiplayerTask,
  MultiplayerThread,
  MultiplayerThreadSummary,
} from '../../../shared/contracts/multiplayer.ts';

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid collaboration response');
  return value as Record<string, unknown>;
}
export function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid collaboration text');
  return value;
}
export function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Invalid collaboration permission');
  return value;
}
export function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid collaboration number');
  return value;
}
export function list<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new Error('Invalid collaboration list');
  return value.map(parse);
}
export function choice<T extends string>(value: unknown, options: readonly T[]): T {
  const match = options.find((option) => option === value);
  if (match === undefined) throw new Error('Invalid collaboration option');
  return match;
}
function ownerVisible(value: unknown): true {
  if (value !== true) throw new Error('The bot owner must be able to view this conversation');
  return true;
}
export function parsePerson(value: unknown): MultiplayerPerson {
  const v = object(value);
  const id = text(v.id), photoUrl = personPhotoUrl(v.photoUrl,id);
  return { id, label: text(v.label), ...(photoUrl ? {photoUrl} : {}) };
}
function company(value: unknown): MultiplayerCompany {
  const v = object(value);
  return { id: text(v.id), name: text(v.name) };
}
export function parseMultiplayerBot(value: unknown): MultiplayerBot {
  const v = object(value);
  return {
    id: text(v.id),
    name: text(v.name),
    owner: parsePerson(v.owner),
    company: company(v.company),
    visibility: choice(v.visibility, ['private', 'invited', 'company']),
    access: choice(v.access, ['owner', 'chat', 'request', 'none']),
    description: text(v.description),
    policyRevision: number(v.policyRevision),
    joined: bool(v.joined),
    ownerCanView: ownerVisible(v.ownerCanView),
    acceptsBotRequests: bool(v.acceptsBotRequests),
    ...(v.avatar === undefined ? {} : { avatar: normalizeAvatar(v.avatar) }),
    ...(v.modelSelection === undefined
      ? {}
      : {
          modelSelection:
            v.modelSelection === null ? null : normalizeModelSelection(v.modelSelection),
        }),
  };
}
export function parseMultiplayerPolicy(value: unknown): MultiplayerPolicy {
  const v = object(value);
  return {
    visibility: choice(v.visibility, ['private', 'invited', 'company']),
    access: choice(v.access, ['chat', 'request']),
    description: text(v.description),
    sharedInstructions: text(v.sharedInstructions),
    guestTools: list(v.guestTools, (item) => choice(item, MULTIPLAYER_GUEST_TOOLS)),
    outgoing: choice(v.outgoing, ['off', 'own', 'selected', 'company']),
    allowedBotIds: list(v.allowedBotIds, text),
    incoming: bool(v.incoming),
  };
}
function member(value: unknown): MultiplayerMember {
  const v = object(value);
  return {
    user: parsePerson(v.user),
    access: choice(v.access, ['chat', 'request']),
    joinedAt: number(v.joinedAt),
  };
}
export function parseMultiplayerInvitation(value: unknown): MultiplayerInvitation {
  const v = object(value);
  return {
    id: text(v.id),
    bot: parseMultiplayerBot(v.bot),
    invitee: parsePerson(v.invitee),
    invitedBy: parsePerson(v.invitedBy),
    access: choice(v.access, ['chat', 'request']),
    status: choice(v.status, ['pending', 'accepted', 'declined', 'revoked', 'expired']),
    createdAt: number(v.createdAt),
    expiresAt: number(v.expiresAt),
  };
}
export function parseMultiplayerSettings(value: unknown): MultiplayerBotSettings {
  const v = object(value);
  return {
    bot: parseMultiplayerBot(v.bot),
    policy: parseMultiplayerPolicy(v.policy),
    members: list(v.members, member),
    invitations: list(v.invitations, parseMultiplayerInvitation),
  };
}
export function parseThreadSummary(value: unknown): MultiplayerThreadSummary {
  const v = object(value),
    source = v.sourceBot === undefined ? undefined : object(v.sourceBot);
  return {
    id: text(v.id),
    bot: parseMultiplayerBot(v.bot),
    title: text(v.title),
    requester: parsePerson(v.requester),
    participants: list(v.participants, parsePerson),
    status: choice(v.status, [
      'draft',
      'pending',
      'open',
      'declined',
      'closed',
      'revoked',
      'expired',
    ]),
    createdAt: number(v.createdAt),
    updatedAt: number(v.updatedAt),
    expiresAt: number(v.expiresAt),
    lastMessage: text(v.lastMessage),
    ownerCanView: ownerVisible(v.ownerCanView),
    canApprove: bool(v.canApprove),
    canSend: bool(v.canSend),
    canCancel: bool(v.canCancel),
    canManageParticipants: bool(v.canManageParticipants),
    // Servers from before per-viewer archiving omit the field.
    archived: v.archived === undefined ? false : bool(v.archived),
    ...(source ? { sourceBot: { id: text(source.id), name: text(source.name) } } : {}),
  };
}
function message(value: unknown): MultiplayerMessage {
  const v = object(value);
  return {
    id: text(v.id),
    kind: choice(v.kind, ['user', 'bot', 'system']),
    content: text(v.content),
    createdAt: number(v.createdAt),
    author: v.author === null ? null : parsePerson(v.author),
    artifactIds: list(v.artifactIds, text),
    ...(v.taskId === undefined ? {} : { taskId: text(v.taskId) }),
  };
}
export function threadArtifactPath(threadId: string, artifactId: string) {
  return `/api/multiplayer/threads/${encodeURIComponent(threadId)}/artifacts/${encodeURIComponent(artifactId)}`;
}
export function parseMultiplayerArtifact(value: unknown, threadId: string): MultiplayerArtifact {
  const v = object(value),
    id = text(v.id),
    url = text(v.url);
  if (url !== threadArtifactPath(threadId, id))
    throw new Error('File access is outside this conversation');
  return { id, name: text(v.name), mime: text(v.mime), size: number(v.size), url };
}
function task(value: unknown): MultiplayerTask {
  const v = object(value);
  return {
    id: text(v.id),
    status: text(v.status),
    createdAt: number(v.createdAt),
    ...(v.error === undefined ? {} : { error: text(v.error) }),
    ...(v.finishedAt === undefined
      ? {}
      : { finishedAt: v.finishedAt === null ? null : number(v.finishedAt) }),
  };
}
export function parseMultiplayerThread(value: unknown): MultiplayerThread {
  const v = object(value),
    base = parseThreadSummary(v);
  return {
    ...base,
    messages: list(v.messages, message),
    artifacts: list(v.artifacts, (item) => parseMultiplayerArtifact(item, base.id)),
    tasks: list(v.tasks, task),
  };
}
export function parseMultiplayerState(value: unknown): MultiplayerState {
  const v = object(value);
  return {
    enabled: bool(v.enabled),
    company: v.company === null ? null : company(v.company),
    currentUser: v.currentUser === null ? null : parsePerson(v.currentUser),
    ownedBots: list(v.ownedBots, parseMultiplayerBot),
    joinedBots: list(v.joinedBots, parseMultiplayerBot),
    invitations: list(v.invitations, parseMultiplayerInvitation),
    threads: list(v.threads, parseThreadSummary),
    ...(v.reason === undefined ? {} : { reason: text(v.reason) }),
  };
}
export function parseMultiplayerDirectory(value: unknown): MultiplayerDirectory {
  return { bots: list(object(value).bots, parseMultiplayerBot) };
}
export function parseMultiplayerPeople(value: unknown): MultiplayerPeople {
  return { people: list(object(value).people, parsePerson) };
}
