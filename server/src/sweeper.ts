/**
 * One timer for all the housekeeping that forgets old entries (idle limiter keys, expired sessions,
 * stale search results). Each job says how often it wants to run; the timer wakes every few
 * seconds and runs the jobs that are due. It starts with the first job and never keeps the
 * process alive.
 */
interface Job {
  run: () => void;
  everyMs: number;
  lastRun: number;
}

const TICK_MS = 5_000;
const jobs = new Set<Job>();
let timer: NodeJS.Timeout | null = null;

/** Run the jobs that are due at `now`. The timer calls this; tests call it with their own clock. */
export function runDueSweeps(now: number = Date.now()) {
  for (const job of jobs) {
    if (now - job.lastRun < job.everyMs) continue;
    job.lastRun = now;
    try {
      job.run();
    } catch (err) {
      console.error("sweep failed:", err); // one broken job must not stop the others
    }
  }
}

/** Run `run` about every `everyMs`. Returns a function that stops it. */
export function onSweep(run: () => void, everyMs: number): () => void {
  const job: Job = { run, everyMs, lastRun: Date.now() };
  jobs.add(job);
  timer ??= setInterval(() => runDueSweeps(), TICK_MS);
  timer.unref();
  return () => {
    jobs.delete(job);
    if (jobs.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}
