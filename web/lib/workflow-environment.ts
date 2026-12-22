// Only keep the environment ID. A pasted Dashboard URL can include unrelated query parameters.
export function environmentFrom(value: string) {
  const trimmed = value.trim();
  if (trimmed === 'default' || /^evm-[a-z0-9]{20}$/.test(trimmed)) return trimmed;
  if (!URL.canParse(trimmed)) return;
  const url = new URL(trimmed);
  if (url.origin !== 'https://dashboard.render.com' || url.username || url.password) return;
  return url.pathname.match(
    /^\/project\/prj-[a-z0-9]+\/environment\/(evm-[a-z0-9]{20})(?:\/|$)/,
  )?.[1];
}

export function savedEnvironment(key: string) {
  try {
    const value = sessionStorage.getItem(key);
    if (value && environmentFrom(value) === value) return value;
  } catch {
    // The setup form also works without browser storage.
  }
}

export function rememberEnvironment(key: string, value: string) {
  const id = environmentFrom(value);
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch {
    // Keep using the current form value.
  }
}
