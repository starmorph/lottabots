import { useState } from 'react';
import { Archive, ArchiveRestore } from 'lucide-react';
import type { MultiplayerThreadSummary } from '../../../shared/contracts/multiplayer.ts';
import { BOT_CONVERSATION_PREVIEW, botConversations } from './presentation';
import { useArchiveThread } from './queries';

/** Authorized conversations stay next to their bot, without a separate profile page. */
export function BotConversationRows({
  botId, botName, threads, selected, onSelect,
}: {
  botId: string;
  botName: string;
  threads: MultiplayerThreadSummary[];
  selected?: string;
  onSelect: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  // null follows the selection: an open archived conversation keeps its list expanded.
  const [showArchived, setShowArchived] = useState<boolean | null>(null);
  const archive = useArchiveThread();
  const { visible, activeCount, archived } = botConversations(threads, botId, { selected, expanded });
  if (!activeCount && !archived.length) return null;
  const archivedOpen = showArchived ?? archived.some(thread => thread.id === selected);
  const row = (thread: MultiplayerThreadSummary) => {
    const pending = archive.isPending && archive.variables.id === thread.id;
    const label = `${thread.archived ? 'Unarchive' : 'Archive'} ${thread.title}`;
    return (
      <div key={thread.id} className="bot-conversation-row">
        <button type="button" className="bot-conversation-open" title={thread.title}
          aria-current={thread.id === selected ? 'page' : undefined}
          onClick={() => onSelect(thread.id)}>
          <span>{thread.title}</span>
        </button>
        {/* Unsent drafts are not conversations yet and have nothing to archive. */}
        {thread.status !== 'draft' && (
          <button type="button" className="bot-conversation-archive" aria-label={label} title={label}
            disabled={pending}
            onClick={() => archive.mutate({ id: thread.id, archived: !thread.archived })}>
            {thread.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
          </button>
        )}
      </div>
    );
  };
  return (
    <nav className="bot-conversation-rows" aria-label={`${botName} conversations`}>
      {visible.map(row)}
      {activeCount > BOT_CONVERSATION_PREVIEW && (
        <button type="button" className="bot-conversations-toggle" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : 'Show all conversations'}</button>
      )}
      {archived.length > 0 && (
        <button type="button" className="bot-conversations-toggle" aria-expanded={archivedOpen}
          onClick={() => setShowArchived(!archivedOpen)}>
          {archivedOpen ? 'Hide archived' : `Archived (${archived.length})`}
        </button>
      )}
      {archivedOpen && archived.map(row)}
      {archive.isError && <p className="bot-conversations-error" role="alert">{archive.error.message}</p>}
    </nav>
  );
}
