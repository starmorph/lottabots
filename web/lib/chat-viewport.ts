/** Only acknowledge the bottom of a saved message inside the readable part of the log. */
export function visibleChatId(
  root: HTMLElement,
  eligible: ReadonlySet<string>,
): string | undefined {
  const bounds = root.getBoundingClientRect();
  let visible: string | undefined;
  for (const element of root.querySelectorAll<HTMLElement>('[data-chat-id]')) {
    const id = element.dataset.chatId;
    if (!id || !eligible.has(id)) continue;
    const rect = element.getBoundingClientRect();
    if (
      rect.bottom > bounds.top + 8 &&
      rect.bottom <= bounds.bottom - 18 &&
      rect.right > bounds.left &&
      rect.left < bounds.right
    )
      visible = id;
  }
  return visible;
}

/** Give scrolling time to settle. Background tabs and obscured logs cannot acknowledge messages. */
export function watchChatViewport(root: HTMLElement, check: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (
        document.visibilityState === 'visible' &&
        document.hasFocus() &&
        !root.closest('[inert], [aria-hidden="true"]')
      )
        check();
    }, 450);
  };
  root.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  window.addEventListener('focus', schedule);
  document.addEventListener('visibilitychange', schedule);
  schedule();
  return () => {
    clearTimeout(timer);
    root.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('focus', schedule);
    document.removeEventListener('visibilitychange', schedule);
  };
}
