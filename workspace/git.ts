// Standalone Node 24 guest module; receives only an expiring operation capability.
export function gitEnvironment(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (
    !value ||
    typeof value !== 'object' ||
    !('baseUrl' in value) ||
    typeof value.baseUrl !== 'string' ||
    !('token' in value) ||
    typeof value.token !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.token) ||
    !('repositories' in value) ||
    !Array.isArray(value.repositories) ||
    value.repositories.length > 1000
  )
    throw new Error('Invalid Git capability');
  const base = new URL(value.baseUrl);
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.protocol !== 'https:' &&
      !(base.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(base.hostname)))
  )
    throw new Error('Invalid Git gateway');
  const pairs: [string, string][] = [
    ['credential.helper', ''],
    ['http.followRedirects', 'false'],
    [`http.${base.href}/.extraHeader`, `Authorization: Bearer ${value.token}`],
  ];
  const repositories: unknown[] = value.repositories;
  for (const repo of repositories) {
    if (
      !repo ||
      typeof repo !== 'object' ||
      !('connectionId' in repo) ||
      typeof repo.connectionId !== 'string' ||
      !/^[a-f0-9-]+$/.test(repo.connectionId) ||
      !('id' in repo) ||
      typeof repo.id !== 'number' ||
      !Number.isSafeInteger(repo.id) ||
      repo.id <= 0 ||
      !('fullName' in repo) ||
      typeof repo.fullName !== 'string' ||
      !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo.fullName)
    )
      throw new Error('Invalid Git repository');
    const target = `${base.href}/${repo.connectionId}/${repo.id}.git`;
    for (const source of [
      `https://github.com/${repo.fullName}.git`,
      `https://github.com/${repo.fullName}`,
    ])
      pairs.push([`url.${target}.insteadOf`, source]);
  }
  const result: Record<string, string> = {
    GIT_CONFIG_COUNT: String(pairs.length),
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'LottaBots',
    GIT_AUTHOR_EMAIL: 'lottabots@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'LottaBots',
    GIT_COMMITTER_EMAIL: 'lottabots@users.noreply.github.com',
  };
  pairs.forEach(([key, value], i) => {
    result[`GIT_CONFIG_KEY_${i}`] = key;
    result[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return result;
}
