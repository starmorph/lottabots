const stages = [
  'image_check',
  'dependencies',
  'user_setup',
  'desktop',
  'display',
  'window_manager',
  'browser',
  'vnc',
  'bridge',
] as const;
export type DesktopStartupFailure = { stage: (typeof stages)[number]; exitCode: number };

// Raw exec output can contain secrets. Retain at most one bounded line while
// assembling markers, and expose only the fixed stage enum and exit status.
export function desktopStartupObserver() {
  let line = '',
    oversized = false;
  let failure: DesktopStartupFailure | undefined;
  return {
    get failure() {
      return failure;
    },
    consume(data: string): DesktopStartupFailure | undefined {
      if (failure) return undefined;
      for (const char of data) {
        if (char !== '\n') {
          if (!oversized && line.length < 100) line += char;
          else {
            line = '';
            oversized = true;
          }
          continue;
        }
        const match =
          !oversized && /^COMPUTER_LAB_BOOTSTRAP_FAILED ([a-z_]+) ([0-9]{1,3})\r?$/.exec(line);
        line = '';
        oversized = false;
        if (!match) continue;
        const stage = stages.find((value) => value === match[1]),
          exitCode = Number(match[2]);
        if (!stage || exitCode < 1 || exitCode > 255) continue;
        failure = { stage, exitCode };
        return failure;
      }
      return undefined;
    },
  };
}
