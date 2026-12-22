/** Observe the live frontend without sharing authentication or workspace state. */
export function watchAppVersion(
  currentVersion: string,
  onChange: (version: string | null) => void,
) {
  let stopped = false;
  let request: AbortController | null = null;
  let available: string | null = null;

  async function check() {
    if (stopped || document.visibilityState === 'hidden' || request) return;
    const controller = new AbortController();
    request = controller;
    try {
      // The query also bypasses intermediary caches of the unversioned marker.
      const response = await fetch(`/app-version.json?check=${Date.now()}`, {
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) return;
      const value: unknown = await response.json();
      if (
        !value ||
        typeof value !== 'object' ||
        !('version' in value) ||
        typeof value.version !== 'string' ||
        !/^[a-zA-Z0-9._-]{1,128}$/.test(value.version) ||
        stopped ||
        controller.signal.aborted
      )
        return;
      const next = value.version === currentVersion ? null : value.version;
      if (next !== available) {
        available = next;
        onChange(next);
      }
    } catch {
      // Offline tabs and deployment downtime aren't evidence of a new version.
    } finally {
      request = null;
    }
  }

  const wake = () => {
    void check();
  };
  const timer = setInterval(wake, 60_000);
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('focus', wake);
  window.addEventListener('online', wake);
  wake();
  return () => {
    stopped = true;
    request?.abort();
    clearInterval(timer);
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('focus', wake);
    window.removeEventListener('online', wake);
  };
}
