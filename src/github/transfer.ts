import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const GIT_DOWNLOAD_LIMIT = 512 * 1024 * 1024;

export class GitTransferLimitError extends Error {
  constructor() {
    super('Git download exceeds 512 MiB. Try a shallow or filtered clone.');
  }
}

/** Keep pack data out of memory and withhold it until the caller rechecks access. */
export async function withGitDownload<T>(
  response: Response,
  deliver: (path: string, size: number) => Promise<T>,
  options: { limit?: number; directory?: string } = {},
): Promise<T> {
  const limit = options.limit ?? GIT_DOWNLOAD_LIMIT;
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new GitTransferLimitError();
  }
  const dir = await mkdtemp(join(options.directory ?? tmpdir(), 'render-bots-git-'));
  try {
    const path = join(dir, 'transfer');
    const file = await open(path, 'wx', 0o600);
    let size = 0;
    try {
      async function* chunks() {
        if (!response.body) return;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > limit) throw new GitTransferLimitError();
          yield chunk;
        }
      }
      await file.writeFile(chunks());
    } finally {
      await file.close();
    }
    return await deliver(path, size);
  } finally {
    await response.body?.cancel().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}
