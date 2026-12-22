/** The collaboration view shown in place of a bot conversation. */
export type MultiplayerView =
  | { kind: 'directory' | 'inbox' }
  | { kind: 'people'; personId?: string }
  | { kind: 'bot'; id: string; ownerId?: string; compose?: MultiplayerCompose }
  | { kind: 'thread'; id: string }
  | { kind: 'conversation'; id: string };

/** Which message box a bot view opens with. */
export type MultiplayerCompose = 'request' | 'chat';

/** URL search params that keep the open collaboration view across refresh and history. */
export type MultiplayerViewSearch = {
  view?: MultiplayerView['kind'];
  id?: string;
  person?: string;
  owner?: string;
  compose?: MultiplayerCompose;
};

const kinds: readonly MultiplayerView['kind'][] = [
  'directory',
  'inbox',
  'people',
  'bot',
  'thread',
  'conversation',
];

function param(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : undefined;
}

/** Validates untrusted URL params; anything inconsistent is dropped rather than guessed. */
export function parseMultiplayerViewSearch(search: Record<string, unknown>): MultiplayerViewSearch {
  const view = kinds.find((kind) => kind === search.view);
  return multiplayerViewSearch(
    view
      ? multiplayerViewFromSearch({
          view,
          id: param(search.id),
          person: param(search.person),
          owner: param(search.owner),
          compose:
            search.compose === 'request' || search.compose === 'chat' ? search.compose : undefined,
        })
      : null,
  );
}

export function multiplayerViewFromSearch(search: MultiplayerViewSearch): MultiplayerView | null {
  switch (search.view) {
    case 'directory':
    case 'inbox':
      return { kind: search.view };
    case 'people':
      return search.person ? { kind: 'people', personId: search.person } : { kind: 'people' };
    case 'bot':
      if (!search.id) return null;
      return {
        kind: 'bot',
        id: search.id,
        ...(search.owner ? { ownerId: search.owner } : {}),
        ...(search.compose ? { compose: search.compose } : {}),
      };
    case 'thread':
    case 'conversation':
      return search.id ? { kind: search.view, id: search.id } : null;
    case undefined:
      return null;
  }
}

/** Only defined keys, so the URL never carries empty params. */
export function multiplayerViewSearch(view: MultiplayerView | null): MultiplayerViewSearch {
  if (!view) return {};
  switch (view.kind) {
    case 'directory':
    case 'inbox':
      return { view: view.kind };
    case 'people':
      return view.personId ? { view: 'people', person: view.personId } : { view: 'people' };
    case 'bot':
      return {
        view: 'bot',
        id: view.id,
        ...(view.ownerId ? { owner: view.ownerId } : {}),
        ...(view.compose ? { compose: view.compose } : {}),
      };
    case 'thread':
    case 'conversation':
      return { view: view.kind, id: view.id };
  }
}
