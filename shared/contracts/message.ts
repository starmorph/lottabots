export type ReplySnapshot = { id: string; kind: string; content: string };
export type MessageContext = ReplySnapshot & {
  reactions?: string[];
  replyTo?: ReplySnapshot;
  streamState?: string;
};
export const REACTABLE_MESSAGE_KINDS = new Set(['assistant', 'handoff-result']);
export const MAX_MESSAGE_REACTIONS = 20;

export function normalizeReaction(emoji: unknown) {
  if (typeof emoji !== 'string' || emoji.length > 64 || !/^\p{RGI_Emoji}$/v.test(emoji))
    throw new Error('Choose one emoji reaction');
  return emoji;
}

export function quoteMessage(message: MessageContext) {
  if (!REACTABLE_MESSAGE_KINDS.has(message.kind)) throw new Error('This message cannot be quoted');
  return { id: message.id, kind: message.kind, content: message.content.slice(0, 6000) };
}

export function messageContext(message: MessageContext) {
  return {
    kind: message.kind,
    content: message.content.slice(0, 6000),
    ...(message.reactions?.length ? { reactions: message.reactions } : {}),
    ...(message.replyTo ? { replyTo: message.replyTo } : {}),
    ...(message.streamState === 'interrupted' ? { incomplete: true } : {}),
  };
}
