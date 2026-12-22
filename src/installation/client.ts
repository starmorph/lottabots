import { readResponseJson } from '../http/response-body.ts';
import { record } from '../../shared/contracts/validation.ts';
export function teamClient(host: string, secret: string) {
  if (!/^[a-z0-9-]+:\d{1,5}$/.test(host) || secret.length < 32)
    throw Error('Invalid private team service');
  return async (input: Record<string, unknown>) => {
    const response = await fetch('http://' + host + '/', {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(25000),
    });
    if (!response.ok) throw Error('Team operation unavailable');
    return record(await readResponseJson(response, 1048576));
  };
}
export type TeamClient = ReturnType<typeof teamClient>;
