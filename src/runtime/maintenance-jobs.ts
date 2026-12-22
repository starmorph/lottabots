type Job = () => Promise<unknown> | void;

/** Jobs run independently, at most once per interval, without overlap or catch-up.
 * Stop admission synchronously. Callers persist interruption before awaiting the drain. */
export function startMaintenanceJobs(
  ready: () => boolean,
  jobs: Record<string, Job>,
  subscribe?: (run: () => boolean) => () => void,
) {
  let stopped = false;
  const running = new Map<string, Promise<void>>();
  const entries = Object.entries(jobs);
  const runJobs = () => {
    const busy = running.size > 0;
    for (const [name, run] of entries) {
      if (!ready() || running.has(name)) continue;
      const task = Promise.resolve()
        .then(async () => {
          if (!stopped && ready()) await run();
        })
        .catch(() => {
          // Provider and persistence errors can contain private payloads.
          console.error(`${name} failed`);
        })
        .finally(() => running.delete(name));
      running.set(name, task);
    }
    return busy;
  };
  const unsubscribe = subscribe ? subscribe(runJobs) : everySecond(runJobs);
  return function stop() {
    stopped = true;
    unsubscribe();
    return Promise.all(running.values());
  };
}

function everySecond(run: () => void) {
  const timer = setInterval(run, 1000);
  timer.unref();
  return () => clearInterval(timer);
}
