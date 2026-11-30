/**
 * Coalesce concurrent `git fetch` calls per repository.
 *
 * Why: several callers (PR checks, autopilot, mirrors) fetch the same ref of
 * the same checkout at the same moment. Each fetch takes git's ref locks, so
 * they race each other and fail with "cannot lock ref" / index.lock noise.
 *
 * Rules:
 *  - Identical fetches (same repo, same key) in flight share ONE run and its
 *    result. A failure reaches every caller that joined it.
 *  - Different fetches in the same repo run one after another, never
 *    together, so git's own locks are never contended by us.
 *  - Waiting is bounded: a caller gives up after `waitMs` (or on `signal`)
 *    with FetchWaitError. Giving up never kills the shared fetch, so the
 *    other callers still get its answer.
 *  - Nothing is cached: once a run settles (ok or not) the next call starts
 *    a fresh one, so a failed fetch is retried, not remembered.
 *
 * Leaf module: no imports, no locks of its own on disk.
 */

export const FETCH_WAIT_MS = 120_000;

export class FetchWaitError extends Error {
  constructor(reason: 'timeout' | 'aborted', waitMs: number) {
    super(reason === 'timeout' ? `gave up waiting ${waitMs}ms for the repository fetch` : 'fetch wait aborted');
    this.name = 'FetchWaitError';
  }
}

export interface CoalesceOptions {
  /** Longest this caller waits (queue + run). Default FETCH_WAIT_MS. */
  waitMs?: number;
  signal?: AbortSignal;
}

const inflight = new Map<string, Promise<unknown>>();
const tails = new Map<string, Promise<unknown>>();

/**
 * Run `run` as the fetch for (`repo`, `key`), or join the identical one
 * already in flight. `repo` is the checkout path; `key` names the fetch
 * (its argv joined is enough).
 */
export function coalesceFetch<T>(repo: string, key: string, run: () => Promise<T>, opts: CoalesceOptions = {}): Promise<T> {
  const id = `${repo}\0${key}`;
  let shared = inflight.get(id) as Promise<T> | undefined;
  if (!shared) {
    const before = tails.get(repo) ?? Promise.resolve();
    const started: Promise<T> = before.then(run);
    shared = started;
    inflight.set(id, started);
    // The tail ignores outcomes: one failed fetch must not block the next.
    const tail = started.then(() => undefined, () => undefined);
    tails.set(repo, tail);
    void tail.then(() => {
      if (inflight.get(id) === started) inflight.delete(id);
      if (tails.get(repo) === tail) tails.delete(repo);
    });
  }
  return bounded(shared, opts);
}

function bounded<T>(shared: Promise<T>, { waitMs = FETCH_WAIT_MS, signal }: CoalesceOptions): Promise<T> {
  if (signal?.aborted) return Promise.reject(new FetchWaitError('aborted', waitMs));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    const onAbort = () => { cleanup(); reject(new FetchWaitError('aborted', waitMs)); };
    const timer = setTimeout(() => { cleanup(); reject(new FetchWaitError('timeout', waitMs)); }, waitMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    shared.then(
      value => { cleanup(); resolve(value); },
      error => { cleanup(); reject(error); },
    );
  });
}

/** Test seam: how many fetches are in flight or queued. */
export function pendingFetchCount(): number {
  return inflight.size;
}
