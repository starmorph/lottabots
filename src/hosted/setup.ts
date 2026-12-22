import { createServer } from 'node:http';

// This is a read-only landing page. There is deliberately no public owner claim,
// database migration, credential input or sandbox operation on this listener.
export function setupServer() {
  return createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.url === '/setup-health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ setup: true, execution: false }));
      return;
    }
    if (req.url !== '/') {
      res.writeHead(req.url === '/healthz' ? 503 : 404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Set up LottaBots</title><main>
   <h1>Set up LottaBots</h1><p>This installation is waiting for its administrator. Sign-in and task execution are disabled.</p>
   <ol><li>Follow the repository README to initialize a new Postgres database and add team members.</li>
   <li>Configure the web and Workflow services with their separate database logins. Set the Workflow relay URL to this site's HTTPS origin.</li>
   <li>Switch off setup mode and change the Blueprint health check to <code>/healthz</code>. Verify two accounts before enabling tasks.</li></ol>
   <p>Keep administrator credentials on the installation machine. This page never accepts passwords or keys.</p></main></html>`);
  });
}
