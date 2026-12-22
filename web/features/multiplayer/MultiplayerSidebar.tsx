import { Compass, Inbox, UsersRound } from 'lucide-react';
import type { MultiplayerState } from '../../../shared/contracts/multiplayer.ts';
import { multiplayerInboxCount } from './presentation';
import './multiplayer.css';
import type { MultiplayerView } from './view-search';
export type { MultiplayerView };
export function MultiplayerSidebar({
  state,
  compact = false,
  selected,
  onSelect,
  peopleUnread = 0,
}: {
  peopleUnread?: number;
  state?: MultiplayerState;
  compact?: boolean;
  filter?: string;
  selected: MultiplayerView | null;
  onSelect: (view: MultiplayerView) => void;
}) {
  const count = multiplayerInboxCount(state);
  return (
    <nav
      className={`multiplayer-sidebar${compact ? ' multiplayer-sidebar-compact' : ''}`}
      aria-label="Workspace navigation"
    >
      {(!state?.enabled || !!state.company) && (
        <button
          className="multiplayer-nav-button"
          aria-label={`People${peopleUnread ? `, ${peopleUnread} unread` : ''}`}
          title={`People${peopleUnread ? ` · ${peopleUnread} unread` : ''}`}
          aria-current={selected?.kind === 'people' ? 'page' : undefined}
          onClick={() => onSelect({ kind: 'people' })}
        >
          <UsersRound size={16} aria-hidden="true" />
          {!compact && (
            <>
              <span>People</span>
              {peopleUnread > 0 && (
                <span className="multiplayer-count people-count" aria-hidden="true">
                  {peopleUnread}
                </span>
              )}
            </>
          )}
        </button>
      )}
      {(!state?.enabled || !!state.company) && (
        <button
          className="multiplayer-nav-button"
          aria-label="Explore company bots"
          title="Explore company bots"
          aria-current={selected?.kind === 'directory' ? 'page' : undefined}
          onClick={() => onSelect({ kind: 'directory' })}
        >
          <Compass size={16} aria-hidden="true" />
          {!compact && <span>Explore company bots</span>}
        </button>
      )}
      <button
        className="multiplayer-nav-button"
        aria-label={`Requests${count ? `, ${count} awaiting your response` : ''}`}
        title={`Requests${count ? ` · ${count} awaiting your response` : ''}`}
        aria-current={selected?.kind === 'inbox' ? 'page' : undefined}
        onClick={() => onSelect({ kind: 'inbox' })}
      >
        <Inbox size={16} aria-hidden="true" />
        {!compact && (
          <>
            <span>Requests</span>
            {count > 0 && (
              <span className="multiplayer-count" aria-hidden="true">
                {count}
              </span>
            )}
          </>
        )}
      </button>
    </nav>
  );
}
