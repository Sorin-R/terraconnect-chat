/** The part of the logger these helpers need. */
export interface WarnLog {
  warn: (obj: unknown, msg?: string) => void;
}

/** Starts a job nobody waits for. A failure is logged and never becomes an unhandled rejection. */
export function inBackground(log: WarnLog, what: string, job: () => Promise<unknown>): void {
  void (async () => {
    try {
      await job();
    } catch (err) {
      log.warn({ err }, `${what} failed`);
    }
  })();
}

/**
 * Runs a job on a timer. A run that takes longer than the interval is never started twice,
 * and a failure is logged instead of stopping the timer. Returns a function that stops it.
 */
export function every(ms: number, log: WarnLog, what: string, job: () => Promise<unknown>): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    inBackground(log, what, async () => {
      try {
        await job();
      } finally {
        running = false;
      }
    });
  }, ms);
  timer.unref();
  return () => clearInterval(timer);
}

const queues = new Map<string, Promise<unknown>>();

/** Runs jobs that share a key one after another, in the order they were asked for. */
export async function oneAtATime<T>(key: string, job: () => Promise<T>): Promise<T> {
  const before = queues.get(key) ?? Promise.resolve();
  const run = before.then(job, job);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, settled);
  try {
    return await run;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}
