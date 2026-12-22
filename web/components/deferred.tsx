import { Suspense, use, useState, type ComponentType, type ReactNode } from 'react';
import { Modal } from './ui';
import { LoadingLabel } from './loading';

// Cache module code only. A failed download can be retried in place without
// losing drafts, resetting the session or repeating a user action.
export function deferred<Props extends object>(
  label: string,
  load: () => Promise<ComponentType<Props>>,
  renderStatus: (status: ReactNode, props: Props) => ReactNode = (status) => status,
) {
  let pending: Promise<ComponentType<Props> | null> | undefined;
  function preload() {
    return (pending ??= load().catch(() => null));
  }
  function Feature(props: Props) {
    const [download, setDownload] = useState(preload);
    const Component = use(download);
    if (Component) return <Component {...props} />;
    return renderStatus(
      <div role="alert" className="flex items-center gap-2">
        Couldn’t load {label}.
        <button
          type="button"
          className="button small"
          onClick={() => {
            pending = undefined;
            setDownload(preload());
          }}
        >
          Retry
        </button>
      </div>,
      props,
    );
  }
  function Deferred(props: Props) {
    return (
      <Suspense
        fallback={renderStatus(
          <div role="status">
            <LoadingLabel>Loading {label}…</LoadingLabel>
          </div>,
          props,
        )}
      >
        <Feature {...props} />
      </Suspense>
    );
  }
  return Object.assign(Deferred, { preload });
}

// A loading dialog must not become another column in the workspace grid.
// Keep it dismissible even if the network is down or a release changed URLs.
export function deferredDialog<Props extends { onClose: () => void }>(
  label: string,
  load: () => Promise<ComponentType<Props>>,
) {
  return deferred(label, load, (status, props) => (
    <Modal title={`Opening ${label}`} onClose={props.onClose}>
      {status}
    </Modal>
  ));
}
