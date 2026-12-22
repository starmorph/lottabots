// The browser only reaches operator endpoints. Guest and worker credentials stay
// in the separate runtime process; this proxy never loads the project's .env.
export async function proxy({ request }: { request: Request }) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/') && url.pathname !== '/login' && url.pathname !== '/healthz')
    return Response.json({ error: 'Not found' }, { status: 404 });
  const target = new URL(`http://127.0.0.1:${process.env.API_PORT || 4321}`);
  target.pathname = url.pathname;
  target.search = url.search;
  const headers = new Headers(request.headers);
  for (const key of [
    'host',
    'connection',
    'content-length',
    'transfer-encoding',
    'accept-encoding',
  ])
    headers.delete(key);
  try {
    return await fetch(target, {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
      duplex: 'half',
      redirect: 'manual',
      signal: request.signal,
    } as RequestInit);
  } catch {
    return Response.json({ error: 'The bot runtime is temporarily unavailable.' }, { status: 503 });
  }
}
