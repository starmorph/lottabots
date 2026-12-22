import { ShieldCheck } from 'lucide-react';
import './encryption-notice.css';

export function EncryptionNotice() {
  return (
    <span className="encryption-notice">
      <ShieldCheck size={16} aria-hidden="true" />
      Encrypted before sending
    </span>
  );
}
