import { deferred } from './deferred';
import { LoadingLabel } from './loading';
import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { authClient } from '../lib/auth';
import { Logo, Icon, Avatar } from './ui';
const TeamSetup = deferred('team setup', async () => (await import('./team-setup')).TeamSetup);
export function SignIn({
  onSignedIn,
  invite,
  cancel,
}: {
  onSignedIn: (destination?: 'team') => void;
  invite?: string;
  cancel: () => void;
}) {
  const [password, setPassword] = useState('');
  const [isSigningIn, setIsSigningIn] = useState(false);
  useEffect(() => {
    const resetOnReturn = (event: PageTransitionEvent) => {
      if (event.persisted) setIsSigningIn(false);
    };
    window.addEventListener('pageshow', resetOnReturn);
    return () => window.removeEventListener('pageshow', resetOnReturn);
  }, []);
  const config = useQuery({
    queryKey: ['auth-config'],
    queryFn: authClient.config,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const login = useMutation({
    mutationFn: async () => {
      if (!config.data || config.data.mode === 'setup')
        throw new Error('Sign-in configuration is unavailable.');
      const redirect = await authClient.login(config.data.mode, password);
      if (redirect) window.location.assign(redirect);
      else {
        onSignedIn();
        setIsSigningIn(false);
      }
    },
    onError: () => setIsSigningIn(false),
  });
  if (config.data?.mode === 'setup')
    return (
      <TeamSetup
        owner
        guided={config.data.guided}
        needsWorkspace={config.data.needsWorkspace}
        onSignedIn={onSignedIn}
        onCancel={cancel}
      />
    );
  if (config.data?.mode === 'team-key' && config.data.invitations && invite)
    return <TeamSetup invite={invite} onSignedIn={onSignedIn} onCancel={cancel} />;
  const callbackError = new URLSearchParams(window.location.search).has('auth_error');
  return (
    <div className="sign-in">
      <header>
        <Logo />
      </header>
      <main className="login-layout">
        <section className="login-intro">
          <div className="login-companions">
            <Avatar name="Pip" botId="welcome-pip" />
            <Avatar name="Miso" botId="welcome-miso" />
            <Avatar name="Nova" botId="welcome-nova" />
          </div>
          <p className="label">Powered by Render Sandboxes</p>
          <h1>
            A home
            <br />
            for your bots.
          </h1>
          <p>
            Each bot gets its own files, tools, and compute. Start with a task and build from there.
          </p>
        </section>
        <form
          className="login-card"
          onSubmit={(e) => {
            e.preventDefault();
            if (!config.data || isSigningIn) return;
            setIsSigningIn(true);
            login.mutate();
          }}
        >
          <h2>Welcome back</h2>
          <p>Open your Bot Hub.</p>
          {(config.data?.mode === 'password' || config.data?.mode === 'team-key') && (
            <label className="field">
              {config.data.mode === 'team-key' ? 'Personal sign-in key' : 'Hub password'}
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoFocus
              />
            </label>
          )}
          {(config.error || login.error || callbackError) && (
            <p className="error" role="alert">
              {config.error?.message ||
                login.error?.message ||
                'Sign-in could not be completed. Please try again.'}
            </p>
          )}
          {config.error ? (
            <button type="button" className="button" onClick={() => void config.refetch()}>
              Try again
            </button>
          ) : (
            <button
              className="button primary"
              disabled={!config.data || isSigningIn}
              aria-busy={isSigningIn}
            >
              {isSigningIn || config.isFetching ? (
                <LoadingLabel>{isSigningIn ? 'Signing in…' : 'Loading sign-in…'}</LoadingLabel>
              ) : (
                <>
                  {config.data?.mode === 'render-okta'
                    ? 'Continue with Okta'
                    : config.data?.mode === 'oidc'
                      ? 'Continue to sign in'
                      : 'Open Bot Hub'}
                  <Icon name="arrow" />
                </>
              )}
            </button>
          )}
        </form>
      </main>
    </div>
  );
}
