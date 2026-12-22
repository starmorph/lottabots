import { useState } from 'react';
import { createRootRoute, HeadContent, Outlet, Scripts } from '@tanstack/react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import stylesheet from '../styles.css?url';
import appearanceStylesheet from '../appearance.css?url';
import { appearanceBootstrap } from '../lib/appearance';
import { AppUpdate } from '../components/app-update';
export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: "LottaBots" },
    ],
    links: [
      { rel: 'manifest', href: '/manifest.webmanifest' },
      { rel: 'stylesheet', href: stylesheet },
      { rel: 'stylesheet', href: appearanceStylesheet },
      { rel: 'icon', href: '/assets/brand/pixel-bot-app-icon.svg', type: 'image/svg+xml' },
      { rel: 'icon', href: '/assets/brand/pixel-bot-app-icon-32.png', type: 'image/png', sizes: '32x32' },
      { rel: 'apple-touch-icon', href: '/assets/brand/pixel-bot-apple-touch-icon.png', sizes: '180x180' },
    ],
  }),
  component: Root,
});
function Root() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: true },
          mutations: { retry: false },
        },
      }),
  );
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: appearanceBootstrap }} />
        <HeadContent />
      </head>
      <body>
        <QueryClientProvider client={client}>
          <Outlet />
          <AppUpdate />
        </QueryClientProvider>
        <Scripts />
      </body>
    </html>
  );
}
