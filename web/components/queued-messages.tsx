import { useState } from 'react';
import type { QueuedMessage } from '../lib/conversation-messages';
import { Icon } from './ui';
import './queued-messages.css';

type Props = {
  botName: string;
  messages: QueuedMessage[];
  onSendNow: (taskId: string) => Promise<unknown>;
  onCancel: (taskId: string) => Promise<unknown>;
};

/** Your messages waiting behind current work, in the order the bot will read them. */
export function QueuedMessages({ botName, messages, onSendNow, onCancel }: Props) {
  const [acting, setActing] = useState(''),
    [notice, setNotice] = useState('');
  if (!messages.length) return null;
  async function act(taskId: string, action: (id: string) => Promise<unknown>, failure: string) {
    if (acting) return;
    setActing(taskId);
    setNotice('');
    try {
      await action(taskId);
    } catch {
      setNotice(failure);
    } finally {
      setActing('');
    }
  }
  return (
    <section className="queued-messages" aria-label={`Messages waiting for ${botName}`}>
      {messages.map(({ chat, taskId }, index) => {
        const files = chat.artifactIds?.length ?? 0;
        return (
          <article key={chat.id} className="queued-message" aria-label="Queued message">
            <div className="queued-message-bubble">
              <p>{chat.content}</p>
              {files > 0 && (
                <span className="queued-message-files">
                  <Icon name="attach" size={12} />
                  {files === 1 ? '1 file' : `${files} files`}
                </span>
              )}
            </div>
            <div className="queued-message-meta">
              <span className="queued-message-state">
                <Icon name="clock" size={12} />
                {taskId ? (index === 0 ? 'Queued · next' : 'Queued') : 'Queuing…'}
              </span>
              {taskId && (
                <>
                  <button
                    type="button"
                    className="queued-message-action"
                    disabled={!!acting}
                    title={`Stop ${botName}'s current work and send this now`}
                    onClick={() =>
                      void act(
                        taskId,
                        onSendNow,
                        'Send now could not be confirmed. Check the current task before trying again.',
                      )
                    }
                  >
                    <Icon name="send" size={12} />
                    {acting === taskId ? 'Sending…' : 'Send now'}
                  </button>
                  <button
                    type="button"
                    className="queued-message-action"
                    disabled={!!acting}
                    aria-label="Cancel queued message"
                    title="Cancel queued message"
                    onClick={() =>
                      void act(taskId, onCancel, 'Cancel could not be confirmed. Try again.')
                    }
                  >
                    <Icon name="close" size={12} />
                  </button>
                </>
              )}
            </div>
          </article>
        );
      })}
      {notice && (
        <p className="queued-messages-notice" role="alert">
          {notice}
        </p>
      )}
    </section>
  );
}
