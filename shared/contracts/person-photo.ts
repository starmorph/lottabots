/** Photos are authenticated application resources, never provider URLs. */
export function personPhotoPath(userId: string, version: string): string {
  return `/api/multiplayer/people/${encodeURIComponent(userId)}/photo/${version}`;
}

export function personPhotoUrl(value: unknown, userId: string): string | undefined {
  if (typeof value !== 'string' || value.length > 1500) return undefined;
  const match = /^(.*\/photo\/)([a-f0-9]{64})\?refresh=(\d{1,12})$/.exec(value);
  if (!match || `${match[1]}${match[2]}` !== personPhotoPath(userId, match[2])) return undefined;
  return value;
}
