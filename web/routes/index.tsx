import { createFileRoute } from '@tanstack/react-router';
import { teamSetupTab, type TeamSetupTab } from '../lib/team-setup';
import { PrivateSession } from '../components/private-session';
import { deferred } from '../components/deferred';
import {
  parseMultiplayerViewSearch,
  type MultiplayerViewSearch,
} from '../features/multiplayer/view-search';

const WorkspacePage = deferred(
  'your Bot Hub',
  async () => (await import('../components/workspace-page')).WorkspacePage,
);

export const Route = createFileRoute('/')({
  ssr: false,
  validateSearch: (
    search: Record<string, unknown>,
  ): { bot?: string; setup?: TeamSetupTab } & MultiplayerViewSearch => ({
    setup: teamSetupTab(search.setup),
    bot: typeof search.bot === 'string' ? search.bot : undefined,
    ...parseMultiplayerViewSearch(search),
  }),
  component: WorkspaceRoute,
});
function WorkspaceRoute() {
  return (
    <PrivateSession>
      <WorkspacePage />
    </PrivateSession>
  );
}
