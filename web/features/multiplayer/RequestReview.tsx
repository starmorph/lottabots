import type { MultiplayerThread } from '../../../shared/contracts/multiplayer.ts';
import { LoadingLabel } from '../../components/loading';
import './request-review.css';

/** Permission controls stay inside the conversation; composing is handled by ChatComposer. */
export function RequestReview({
  thread,
  busy,
  unconfirmed = thread.status === 'draft' && thread.canApprove && !thread.canCancel,
  onReview,
  onCancel,
  executionEnabled = true,
}: {
  thread: MultiplayerThread;
  busy: boolean;
  executionEnabled?: boolean;
  unconfirmed?: boolean;
  onReview: (action: 'send' | 'approve' | 'decline') => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  if (!unconfirmed && thread.status !== 'pending') return null;
  return (
    <div className="shared-request-status">
      <p role="status">
        {unconfirmed ? (
          busy ? (
            <LoadingLabel>Sending…</LoadingLabel>
          ) : (
            'Delivery is unconfirmed. Finish sending the same message to check its delivery.'
          )
        ) : thread.canApprove ? (
          `${thread.requester.label} is asking ${thread.bot.name} for help. Approve to start work.`
        ) : (
          `Waiting for ${thread.bot.owner.label} to approve before ${thread.bot.name} starts.`
        )}
      </p>
      <div className="shared-request-actions">
        {unconfirmed ? (
          <button
            className="button small"
            disabled={busy || !executionEnabled}
            onClick={() => void onReview('send')}
          >
            Finish sending
          </button>
        ) : thread.canApprove ? (
          <>
            <button
              className="button small primary"
              disabled={busy || !executionEnabled}
              onClick={() => void onReview('approve')}
            >
              {busy ? <LoadingLabel>Approving…</LoadingLabel> : 'Approve and start'}
            </button>
            <button
              className="button small"
              disabled={busy}
              onClick={() => void onReview('decline')}
            >
              Decline
            </button>
          </>
        ) : thread.canCancel ? (
          <button className="button small" disabled={busy} onClick={() => void onCancel()}>
            Cancel request
          </button>
        ) : null}
      </div>
    </div>
  );
}
