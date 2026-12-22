// Older Blueprints omit this setting. Render can suffix the requested database name.
export function privateDatabaseName(env: NodeJS.ProcessEnv): string {
  const name = env.BOTS_DATABASE_NAME ?? 'render_bots';
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(name)) throw Error('Invalid BOTS_DATABASE_NAME');
  return name;
}
