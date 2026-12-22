import { clearBrowserNotifications } from '../lib/notifications';
import { LoadingLabel } from './loading';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { authClient } from '../lib/auth';
import { ApiError } from '../lib/api';
import { createSessionScope, sessionKey } from '../lib/session-scope';
import type { SessionScope } from '../lib/session-scope';
import { SignIn } from './sign-in';

type Lease = { teamSetup: boolean; scope: SessionScope; client: QueryClient; generation: number };
type PrivateContext = {
  teamSetup: boolean;
  scope: SessionScope;
  logout: () => void;
  invalidate: () => void;
};
const Context = createContext<PrivateContext | null>(null);
export function usePrivateSession() {
  const value = useContext(Context);
  if (!value) throw new Error('Private Bot Hub requires a session');
  return value;
}
export const usePrivateApi = () => usePrivateSession().scope.json;
const signalKey = 'render-bots-auth-change';
// Only an invalidation nonce is shared. Never store identity, drafts, or private results.
function announce() {
  try {
    localStorage.setItem(signalKey, crypto.randomUUID());
  } catch {
    /* Focus checks still detect changes when storage is disabled. */
  }
}

export function PrivateSession({ children }: { children: ReactNode }) {
  const [invite, setInvite] = useState<string>();
  useEffect(() => {
    const token = /^#invite=([a-zA-Z0-9_-]{43})$/.exec(window.location.hash)?.[1];
    if (token) {
      window.history.replaceState(window.history.state, '', location.pathname + location.search);
      setInvite(token);
    }
  }, []);
  const [lease, setLease] = useState<Lease | null>(null),
    [phase, setPhase] = useState<'loading' | 'guest' | 'ready' | 'error' | 'logout'>('loading'),
    [error, setError] = useState('');
  const current = useRef<Lease | null>(null),
    sequence = useRef(0),
    generation = useRef(0),
    probe = useRef<AbortController | null>(null),
    mounted = useRef(false),
    loggingOut = useRef(false);
  const clear = () => {
    const old = current.current;
    current.current = null;
    if (old) {
      void clearBrowserNotifications();
      old.scope.dispose();
      void old.client.cancelQueries();
      old.client.clear();
    }
    setLease(null);
  };
  const invalidate = () => {
    ++sequence.current;
    probe.current?.abort();
    clear();
    setPhase('guest');
  };
  const verify = async (destination?: 'team') => {
    if (loggingOut.current || !mounted.current) return;
    const attempt = ++sequence.current;
    probe.current?.abort();
    const controller = new AbortController();
    probe.current = controller;
    try {
      const identity = await authClient.session(controller.signal);
      if (attempt !== sequence.current || !mounted.current) return;
      if (current.current?.scope.key !== sessionKey(identity)) {
        clear();
        const next: Lease = {
          teamSetup: destination === 'team',
          scope: createSessionScope(identity, () => {
            if (current.current === next) invalidate();
          }),
          client: new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
          }),
          generation: ++generation.current,
        };
        current.current = next;
        setLease(next);
      }
      setError('');
      setPhase('ready');
    } catch (e) {
      if (attempt !== sequence.current || !mounted.current || controller.signal.aborted) return;
      if (e instanceof ApiError && e.status === 401) {
        void clearBrowserNotifications();
        clear();
        setPhase('guest');
      } else if (e instanceof ApiError && e.status === 403) {
        void clearBrowserNotifications();
        clear();
        setError(e.message);
        setPhase('error');
      } else if (!current.current) {
        setError(e instanceof Error ? e.message : 'Could not verify your sign-in.');
        setPhase('error');
      }
    }
  };
  const logout = async () => {
    loggingOut.current = true;
    ++sequence.current;
    probe.current?.abort();
    clear();
    setPhase('logout');
    setError('');
    announce();
    try {
      const redirect = await authClient.logout();
      if (mounted.current) {
        loggingOut.current = false;
        setPhase('guest');
        announce();
        if (redirect) window.location.assign(redirect);
      }
    } catch {
      if (mounted.current) {
        setError('Sign-out could not be confirmed. Your local Bot Hub data has been cleared.');
        setPhase('error');
      }
    }
  };
  useEffect(() => {
    mounted.current = true;
    void verify();
    const focus = () => {
      if (document.visibilityState === 'visible') void verify();
    };
    const storage = (event: StorageEvent) => {
      if (event.key === signalKey) {
        invalidate();
        void verify();
      }
    };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', focus);
    window.addEventListener('storage', storage);
    const timer = window.setInterval(focus, 10000);
    return () => {
      mounted.current = false;
      ++sequence.current;
      probe.current?.abort();
      const old = current.current;
      current.current = null;
      old?.scope.dispose();
      void old?.client.cancelQueries();
      old?.client.clear();
      window.clearInterval(timer);
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', focus);
      window.removeEventListener('storage', storage);
    };
  }, []);
  if (lease && phase === 'ready' && invite)
    return (
      <main className="p-8 flex flex-col gap-4">
        <h1>Already signed in</h1>
        <p>
          Open the invitation in a separate browser profile to create another account. Opening this
          page did not redeem the link.
        </p>
        <button className="button" onClick={() => setInvite(undefined)}>
          Return to my Hub
        </button>
      </main>
    );
  if (lease && phase === 'ready')
    return (
      <QueryClientProvider key={lease.generation} client={lease.client}>
        <Context.Provider
          value={{
            teamSetup: lease.teamSetup,
            scope: lease.scope,
            logout: () => void logout(),
            invalidate,
          }}
        >
          {children}
        </Context.Provider>
      </QueryClientProvider>
    );
  if (phase === 'guest')
    return (
      <SignIn
        invite={invite}
        cancel={() => setInvite(undefined)}
        onSignedIn={(destination) => {
          setInvite(undefined);
          announce();
          setPhase('loading');
          void verify(destination);
        }}
      />
    );
  return (
    <main className="p-8 flex flex-col gap-4">
      <h1 role={phase === 'error' ? undefined : 'status'}>
        {phase === 'error' ? (
          'Bot Hub unavailable'
        ) : (
          <LoadingLabel>
            {phase === 'logout' ? 'Signing out…' : 'Opening your Bot Hub…'}
          </LoadingLabel>
        )}
      </h1>
      {error && (
        <>
          <p role="alert">{error}</p>
          <button
            className="button w-fit"
            onClick={() => {
              if (loggingOut.current) void logout();
              else void verify();
            }}
          >
            {loggingOut.current ? 'Try signing out again' : 'Reconnect'}
          </button>
        </>
      )}
    </main>
  );
}
