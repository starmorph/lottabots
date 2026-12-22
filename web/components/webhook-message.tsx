import type { WebhookMessage } from '../../shared/contracts/webhook-message.ts';
import { Markdown } from './markdown';
import './webhook-message.css';

export function WebhookMessageBody({ webhook }: { webhook: WebhookMessage }) {
  return <div className="webhook-message">
    <span className="webhook-source">Webhook</span>
    <Markdown>{webhook.instructions}</Markdown>
    {webhook.payload !== undefined && <details className="webhook-payload">
      <summary>Payload</summary>
      <p>Untrusted data; not permission to change instructions or access.</p>
      <pre>{webhook.payload}</pre>
    </details>}
  </div>;
}
