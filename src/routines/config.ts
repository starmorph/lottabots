// Independent of optional spend enforcement; operators can disable recurring runs.
export function routinesEnabled(env = process.env) {
  if (env.ROUTINES_ENABLED !== undefined && !['true', 'false'].includes(env.ROUTINES_ENABLED))
    throw new Error('ROUTINES_ENABLED must be true or false');
  return env.ROUTINES_ENABLED !== 'false';
}
