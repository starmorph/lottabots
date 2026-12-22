/** UI preference only. Completion always comes from the scoped server snapshot. */
export type GuideSession = {
  botId: string;
  minimized: boolean;
  dismissed: boolean;
};
const storageKey = (scopeKey: string) => `render-bots-guide:${scopeKey}`;
export function readGuideSession(
  storage: Pick<Storage, 'getItem'>,
  scopeKey: string,
): GuideSession | null {
  try {
    const value: unknown = JSON.parse(storage.getItem(storageKey(scopeKey)) ?? 'null');
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      !('botId' in value) ||
      typeof value.botId !== 'string' ||
      !value.botId ||
      value.botId.length > 128 ||
      !('minimized' in value) ||
      typeof value.minimized !== 'boolean' ||
      !('dismissed' in value) ||
      typeof value.dismissed !== 'boolean'
    )
      return null;
    return { botId: value.botId, minimized: value.minimized, dismissed: value.dismissed };
  } catch {
    return null;
  }
}
export function saveGuideSession(
  storage: Pick<Storage, 'setItem' | 'removeItem'>,
  scopeKey: string,
  guide: GuideSession | null,
) {
  try {
    if (guide) storage.setItem(storageKey(scopeKey), JSON.stringify(guide));
    else storage.removeItem(storageKey(scopeKey));
  } catch {
    /* The guide still works when browser storage is unavailable. */
  }
}
