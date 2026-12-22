import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { watchAppVersion } from '../lib/app-version.ts';
import './app-update.css';

export function AppUpdate() {
  const [version, setVersion] = useState<string | null>(null);
  const [deferred, setDeferred] = useState<string | null>(null);
  const reminder = useRef<HTMLButtonElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);
  const focusAfterAction = useRef(false);
  const collapsed = version !== null && version === deferred;

  useEffect(() => {
    const currentVersion: unknown = import.meta.env.VITE_APP_VERSION;
    if (!import.meta.env.PROD || typeof currentVersion !== 'string' || !currentVersion) return;
    return watchAppVersion(currentVersion, setVersion);
  }, []);
  useEffect(() => {
    if (!focusAfterAction.current) return;
    focusAfterAction.current = false;
    (collapsed ? reminder : refresh).current?.focus();
  }, [collapsed]);

  if (!version) return null;
  return (
    <aside className="app-update" aria-label="App update">
      {collapsed ? (
        <button
          ref={reminder}
          type="button"
          className="app-update-reminder"
          onClick={() => {
            focusAfterAction.current = true;
            setDeferred(null);
          }}
        >
          <RefreshCw size={14} aria-hidden="true" />
          Update available
        </button>
      ) : (
        <section className="app-update-toast">
          <div className="app-update-intro">
            <RefreshCw size={18} aria-hidden="true" />
            <div role="status">
              <h2>New version available</h2>
              <p>Refresh to get the latest version of LottaBots.</p>
            </div>
          </div>
          <div className="app-update-actions">
            <button
              type="button"
              className="app-update-later"
              onClick={() => {
                focusAfterAction.current = true;
                setDeferred(version);
              }}
            >
              Later
            </button>
            <button
              ref={refresh}
              type="button"
              className="app-update-refresh"
              onClick={() => window.location.reload()}
            >
              Refresh
            </button>
          </div>
        </section>
      )}
    </aside>
  );
}
