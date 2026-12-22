export function teamSetupTab(value: unknown) {
  return value === 'team' || value === 'providers' || value === 'tasks' ? value : undefined;
}

export type TeamSetupTab = NonNullable<ReturnType<typeof teamSetupTab>>;
