import type { Sidebar } from './entities.ts';

/** Unordered bots retain their original order after explicitly positioned bots. */
export function sortSidebarBots<T extends { sidebar?: Sidebar }>(bots: readonly T[]): T[] {
  return [...bots].sort(
    (a, b) =>
      (a.sidebar?.order ?? Number.MAX_SAFE_INTEGER) - (b.sidebar?.order ?? Number.MAX_SAFE_INTEGER),
  );
}

export function sameSidebarGroup(a: Sidebar, b: Sidebar): boolean {
  return !!a.pinned === !!b.pinned && (!!a.pinned || (a.section || '') === (b.section || ''));
}
