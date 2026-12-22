import { avatarIndicator } from '../../components/avatar-parts';
import { defaultAvatar } from '../../../shared/contracts/avatar.ts';
import { Share2, UsersRound } from 'lucide-react';
import type { MultiplayerBot } from '../../../shared/contracts/multiplayer.ts';
import { multiplayerBadge } from '../../../shared/contracts/multiplayer.ts';
import { accessLabel, visibilityLabel } from './presentation';
export function SharedBotBadge({ bot }: { bot: MultiplayerBot | undefined }) {
  if (!bot || !multiplayerBadge(bot)) return null;
  const BadgeIcon = bot.access === 'owner' ? Share2 : UsersRound;
  const label = `${visibilityLabel(bot)} · Managed by ${bot.owner.label} · ${accessLabel(bot)}`;
  return (
    <span
      className="multiplayer-avatar-badge"
      style={{ color: avatarIndicator((bot.avatar ?? defaultAvatar(bot.id)).color) }}
      role="img"
      aria-label={label}
      title={label}
    >
      <BadgeIcon size={11} strokeWidth={2} aria-hidden="true" />
    </span>
  );
}
