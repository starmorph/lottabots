import { visibleChatId, watchChatViewport } from './chat-viewport';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Bot, Chat } from './api';
import { usePrivateSession } from '../components/private-session';
import { visibleUnreadMessage } from './conversation-messages';

export function useChatReadPosition(
  bot: Bot,
  messages: Chat[],
  viewport: RefObject<HTMLDivElement | null>,
  readable: boolean,
) {
  const { scope } = usePrivateSession(),
    client = useQueryClient(),
    attempted = useRef(''),
    pending = useRef(false);
  const entryUnread = useRef(!!bot.sidebar?.unread),
    positioned = useRef(false);
  // Conversation is keyed by bot ID. Keep the entry boundary for this visit:
  // read acknowledgements and live replies must not insert/remove layout above the reader.
  const [divider] = useState(() =>
    bot.sidebar?.unread
      ? visibleUnreadMessage(bot.chats, messages, bot.sidebar?.unreadFromId)
      : undefined,
  );
  const [autoScroll, setAutoScroll] = useState(!divider);
  useEffect(() => {
    const root = viewport.current;
    if (!root || !entryUnread.current || positioned.current || !divider) return;
    const frame = requestAnimationFrame(() => {
      const target = Array.from(root.querySelectorAll<HTMLElement>('[data-chat-id]')).find(
        (e) => e.dataset.chatId === divider,
      );
      if (target) {
        root.scrollTop +=
          target.getBoundingClientRect().top - root.getBoundingClientRect().top - 16;
        positioned.current = true;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [divider, viewport]);
  useEffect(() => {
    const root = viewport.current;
    if (!bot.sidebar?.unread) attempted.current = '';
    if (!root || !readable || (autoScroll && !bot.sidebar?.unread)) return;
    const first = bot.chats.findIndex((m) => m.id === bot.sidebar?.unreadFromId);
    const saved = new Set(bot.chats.slice(Math.max(first, 0)).map((m) => m.id));
    return watchChatViewport(root, () => {
      if (root.scrollHeight - root.clientHeight - root.scrollTop < 32) setAutoScroll(true);
      if (!bot.sidebar?.unread || pending.current) return;
      const visible = visibleChatId(root, saved);
      if (!visible || visible === attempted.current) return;
      attempted.current = visible;
      pending.current = true;
      void scope
        .json(`/api/bots/${encodeURIComponent(bot.id)}/sidebar`, { readThroughId: visible })
        .then(() => {
          scope.assertActive();
          return client.invalidateQueries({ queryKey: ['workspace'] });
        })
        .catch(() => {
          attempted.current = '';
        })
        .finally(() => {
          pending.current = false;
        });
    });
  }, [
    autoScroll,
    bot.chats,
    bot.id,
    bot.sidebar?.unread,
    bot.sidebar?.unreadFromId,
    readable,
    client,
    scope,
    viewport,
  ]);
  return { divider, autoScroll };
}
