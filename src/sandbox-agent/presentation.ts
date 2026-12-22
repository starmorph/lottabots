import type { AgentOptions, ModelCallbacks } from '../../shared/contracts/model.ts';

/** One in-flight reply write and one replaceable pending snapshot. Provider
 * generation never waits for progress delivery; completion drains the bounded
 * writer before another attempt or the guest's final reply can publish. */
export function modelPresentation({
  event,
  turn,
  modelAttempt,
  debugEnabled,
}: {
  event: AgentOptions['event'];
  turn: number;
  modelAttempt: number;
  debugEnabled: boolean;
}) {
  let text = '';
  let pending: string | undefined = '';
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let disabled = false;
  let sawText = false;
  let lastWriteAt = 0;
  const safeEvent = async (kind: string, value: string, metadata: Record<string, unknown>) => {
    try {
      await event(kind, value, metadata);
    } catch {
      /* Progress cannot invalidate generation. */
    }
  };
  const started = safeEvent('activity', '', {
    phase: 'thinking',
    state: 'started',
    turn,
    modelAttempt,
  });
  const schedule = () => {
    if (closed || disabled || active || timer || pending === undefined) return;
    const delay = Math.max(0, 50 - (Date.now() - lastWriteAt));
    if (!delay) {
      write();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      write();
    }, delay);
    timer.unref();
  };
  const write = () => {
    if (disabled || active || pending === undefined) return;
    const snapshot = pending;
    pending = undefined;
    lastWriteAt = Date.now();
    active = (async () => {
      try {
        await event('reply', snapshot, { turn, modelAttempt, state: 'streaming' });
      } catch {
        disabled = true;
        pending = undefined;
      }
    })().finally(() => {
      active = undefined;
      schedule();
    });
  };
  // Start the reset immediately so a fast first delta cannot replace it in the
  // pending slot. Writes remain serialized across the whole attempt.
  write();
  return {
    onTextDelta: (delta: string): void => {
      if (closed || disabled) return;
      const next = (text + delta).slice(0, 40_000);
      if (next === text) return;
      text = next;
      pending = text;
      if (!sawText) {
        sawText = true;
        if (!active) write();
      }
      schedule();
    },
    onDiagnostic: ((diagnostic) =>
      debugEnabled
        ? safeEvent('debug', '', { ...diagnostic, turn, operation: `model:${turn}`, modelAttempt })
        : Promise.resolve()) satisfies NonNullable<ModelCallbacks['onDiagnostic']>,
    onToolActivity: ((name, status) =>
      safeEvent('activity', '', {
        phase: 'tool',
        state: status,
        tool: name,
        turn,
        modelAttempt,
      })) satisfies NonNullable<ModelCallbacks['onToolActivity']>,
    finish: async (): Promise<void> => {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      // event uses the trusted relay's 15s request timeout. Do not race that
      // request: a detached write could arrive after the final reply or reset.
      if (active) await active;
      if (!disabled && pending !== undefined) {
        write();
        if (active) await active;
      }
      await started;
      await safeEvent('activity', '', { phase: 'thinking', state: 'finished', turn, modelAttempt });
    },
  };
}
