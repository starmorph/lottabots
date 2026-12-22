import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon, Modal } from './ui';

export function InspectorPanel({
  open,
  docked,
  title,
  onClose,
  onSettings,
  profile,
  children,
  resizeHandle,
}: {
  open: boolean;
  docked: boolean;
  title: string;
  onClose: () => void;
  onSettings: () => void;
  profile: ReactNode;
  children: ReactNode;
  resizeHandle: ReactNode;
}) {
  const [present, setPresent] = useState(open);
  useEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    const timer = window.setTimeout(
      () => setPresent(false),
      matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 240,
    );
    return () => window.clearTimeout(timer);
  }, [open]);
  const settings = (
    <button
      className="icon-button inspector-settings"
      aria-label="Bot settings"
      title="Bot settings"
      onClick={onSettings}
    >
      <Icon name="settings" size={16} />
    </button>
  );
  if (!docked)
    return (
      <Modal
        title={title}
        className="bot-inspector-modal"
        leadingAction={
          <div className="inspector-mobile-heading">
            {profile}
            {settings}
          </div>
        }
        onClose={onClose}
      >
        {children}
      </Modal>
    );
  return (
    <section className="inspector-dock" aria-label={title} inert={!open} aria-hidden={!open}>
      {resizeHandle}
      <header className="inspector-dock-heading">
        {profile}
        {settings}
        <button
          className="icon-button inspector-close"
          aria-label="Close bot sidebar"
          title="Hide bot details"
          onClick={onClose}
        >
          <Icon name="close" size={17} />
        </button>
      </header>
      <div className="inspector-dock-content">{(open || present) && children}</div>
    </section>
  );
}
