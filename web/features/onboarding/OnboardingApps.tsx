import { useQuery } from '@tanstack/react-query';
import { Check, ChevronRight } from 'lucide-react';
import type { SlackSignInFailure } from '../../../shared/contracts/slack.ts';
import { usePrivateSession } from '../../components/private-session';
import { LoadingLabel } from '../../components/loading';
import { SIGN_IN_FAILURES, useSlackConnect, useSlackSettings } from '../../components/slack-settings';
import { AppIcon } from '../connections/AppIcon';
import type { ConnectionsSnapshot } from '../connections/contracts';
import '../connections/connections.css';

export type AppSetupTarget = { pluginId: string; definitionId: string; connectionId?: string };
type AppRow = {
  id: string;
  name: string;
  summary: string;
  connected: boolean;
  /** Absent when only Connections can finish the setup. */
  target?: AppSetupTarget;
};

/** GitHub and Notion still need repository and bot access chosen in Connections after sign-in. */
const GUIDED_APPS = [
  { id: 'github', name: 'GitHub', summary: 'Code and pull requests' },
  { id: 'notion', name: 'Notion', summary: 'Pages and databases' },
] as const;

/** Rows for the apps this deployment has configured, from metadata only. */
export function guidedAppRows(snapshot: ConnectionsSnapshot): AppRow[] {
  return GUIDED_APPS.flatMap((app) => {
    const plugin = snapshot.plugins.find((item) => item.id === app.id);
    const definition = plugin?.connections.find((item) => item.availability === 'available');
    if (plugin?.availability !== 'available' || !definition) return [];
    const connections = snapshot.connections.filter((item) => item.pluginId === app.id);
    const connected = connections.some((item) => item.status === 'connected');
    const existing = connections.find((item) => item.definitionId === definition.id);
    return [
      {
        ...app,
        connected,
        target: {
          pluginId: app.id,
          definitionId: definition.id,
          ...(existing ? { connectionId: existing.id } : {}),
        },
      },
    ];
  });
}

/** One row per configured app: Slack signs in right here; the others open their setup. */
export function OnboardingApps({
  disabled,
  slackFailure,
  onSetup,
}: {
  disabled: boolean;
  slackFailure: SlackSignInFailure | null;
  onSetup: (target: AppSetupTarget) => void;
}) {
  const { scope } = usePrivateSession();
  const slack = useSlackSettings();
  const connectSlack = useSlackConnect('onboarding');
  const connections = useQuery({
    queryKey: ['onboarding-connections'],
    queryFn: ({ signal }) => scope.json<ConnectionsSnapshot>('/api/connections', undefined, signal),
    refetchInterval: 5000,
    retry: false,
  });
  const apps = connections.data ? guidedAppRows(connections.data) : [];
  const slackReady = slack.data?.configured === true;
  if (slack.isPending || connections.isPending)
    return (
      <p className="onboarding-apps-status" role="status">
        <LoadingLabel>Checking your apps…</LoadingLabel>
      </p>
    );
  if (!slackReady && !apps.length)
    return (
      <p className="onboarding-apps-status">
        No apps are set up for this workspace yet. Use All connections to see what’s available.
      </p>
    );
  const slackError = connectSlack.error
    ? connectSlack.error.message
    : slackFailure
      ? SIGN_IN_FAILURES[slackFailure]
      : '';
  return (
    <div className="onboarding-apps">
      <ul aria-label="Apps to connect">
        {slackReady && (
          <li>
            <AppIcon pluginId="slack" />
            <span className="onboarding-app-copy">
              <strong>Slack</strong>
              <small>Talk to your bots in Slack and show your photo to coworkers</small>
            </span>
            {slack.data?.linked ? (
              <Connected name="Slack" />
            ) : slack.data?.signIn ? (
              <button
                type="button"
                className="button small primary"
                disabled={disabled || connectSlack.isPending}
                onClick={() => connectSlack.mutate()}
              >
                {connectSlack.isPending ? (
                  <LoadingLabel>Opening Slack…</LoadingLabel>
                ) : (
                  'Connect with Slack'
                )}
              </button>
            ) : (
              <span className="onboarding-app-note">Link it from All connections</span>
            )}
          </li>
        )}
        {apps.map((app) => (
          <li key={app.id}>
            <AppIcon pluginId={app.id} />
            <span className="onboarding-app-copy">
              <strong>{app.name}</strong>
              <small>{app.summary}</small>
            </span>
            {app.connected ? (
              <Connected name={app.name} />
            ) : (
              app.target && (
                <button
                  type="button"
                  className="button small"
                  disabled={disabled}
                  aria-label={`Connect ${app.name}`}
                  onClick={() => app.target && onSetup(app.target)}
                >
                  Connect <ChevronRight size={14} />
                </button>
              )
            )}
          </li>
        ))}
      </ul>
      {slackError && (
        <p role="alert" className="onboarding-error">
          {slackError}
        </p>
      )}
    </div>
  );
}

function Connected({ name }: { name: string }) {
  return (
    <span className="onboarding-app-connected">
      <Check size={14} aria-hidden="true" />
      Connected<span className="sr-only"> to {name}</span>
    </span>
  );
}
