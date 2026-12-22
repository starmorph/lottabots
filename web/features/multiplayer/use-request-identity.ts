import { useRef } from 'react';
/** Keep the same submission identity after an uncertain response; edits get a new identity. */
export function useRequestIdentity() {
  const entries = useRef(new Map<string, { fingerprint: string; id: string }>());
  return {
    get: (action: string, input: unknown) => {
      const fingerprint = JSON.stringify(input),
        previous = entries.current.get(action);
      if (previous?.fingerprint === fingerprint) return previous.id;
      const id = crypto.randomUUID();
      entries.current.set(action, { fingerprint, id });
      return id;
    },
    clear: (action: string) => entries.current.delete(action),
  };
}
