import type {
  MultiplayerBot,
  MultiplayerThreadSummary,
} from '../../../shared/contracts/multiplayer.ts';
import { modelLabel } from '../../../shared/contracts/model-options.ts';
import { PROVIDER_LABELS } from '../../components/provider-logo';
import { Avatar } from '../../components/ui';
import { SharedBotBadge } from './SharedBotBadge';
import { accessLabel, sharedBotActivity, visibleSharedBots } from './presentation';
import type { MultiplayerView } from './MultiplayerSidebar';
import './multiplayer.css';
export function SharedBotRows({
  bots,
  threads,
  selected,
  onSelect,
  filter,
  compact = false,
}: {
  bots: MultiplayerBot[];
  threads: MultiplayerThreadSummary[];
  selected: MultiplayerView | null;
  onSelect: (view: MultiplayerView) => void;
  filter: string;
  compact?: boolean;
}) {
  return (
    <>
      {visibleSharedBots(bots, filter, threads).map((bot) => {
        const activity = sharedBotActivity(bot, threads);
        const active =
          selected?.kind === 'bot'
            ? selected.id === bot.id
            : selected?.kind === 'thread' &&
              threads.some((thread) => thread.id === selected.id && thread.bot.id === bot.id);
        return (
          <div key={bot.id} className={`bot-row-wrap shared-bot-row${active ? ' selected' : ''}`}>
            <button
              className="bot-row"
              aria-label={bot.name}
              aria-current={active ? 'page' : undefined}
              title={`${bot.name} · Managed by ${bot.owner.label} · ${accessLabel(bot)}${bot.modelSelection ? ` · Model: ${modelLabel(bot.modelSelection)} · ${PROVIDER_LABELS[bot.modelSelection.provider]}` : ''}`}
              onClick={() =>
                onSelect(
                  activity.thread
                    ? { kind: 'thread', id: activity.thread.id }
                    : // No chat of your own yet: open the bot ready to type.
                      { kind: 'bot', id: bot.id, ...(bot.access === 'chat' ? { compose: 'chat' } : {}) },
                )
              }
            >
              <span className="multiplayer-avatar">
                <Avatar name={bot.name} botId={bot.id} config={bot.avatar} decorative />
                <SharedBotBadge bot={bot} />
              </span>
              {!compact && (
                <span className="bot-row-copy">
                  <span className="bot-row-name">
                    <span className="truncate">{bot.name}</span>
                  </span>
                  <span className="bot-row-preview text-sm text-muted truncate">
                    <span className="shared-bot-owner">{bot.owner.label} · </span>
                    {activity.preview}
                  </span>
                </span>
              )}
            </button>
          </div>
        );
      })}
    </>
  );
}
