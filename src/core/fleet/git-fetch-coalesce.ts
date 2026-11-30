/**
 * One git fetch per repository at a time. Callers that ask for the same fetch
 * while one is running share its result instead of starting another, and wait
 * at most `waitMs` for it. Nothing is cached once a fetch settles, so a failed
 * fetch never poisons the next caller: it simply starts a fresh one.
 */
export const DEFAULT_FETCH_WAIT_MS = 15_000;

export class FetchWaitTimeoutError extends Error {
  constructor(readonly key: string, readonly waitMs: number) {
    super(`gave up waiting ${waitMs}ms for a running git fetch`);
    this.name = 'FetchWaitTimeoutError';
  }
}

export type FetchFlights = Map<string, Promise<unknown>>;
const sharedFlights: FetchFlights = new Map();

/** Key by repository and the exact refs requested; different refs never share a result. */
export const fetchKey = (repoDir: string, args: readonly string[]): string => `${repoDir}\0${args.join('\0')}`;

export function coalesceFetch<T>(
  key: string,
  run: () => Promise<T>,
  opts: { waitMs?: number; flights?: FetchFlights } = {},
): Promise<T> {
  const flights = opts.flights ?? sharedFlights;
  const waitMs = opts.waitMs ?? DEFAULT_FETCH_WAIT_MS;
  let flight = flights.get(key) as Promise<T> | undefined;
  if (!flight) {
    // Start inside a promise so a synchronous throw also settles (and clears) the flight.
    const started: Promise<T> = Promise.resolve().then(run).finally(() => {
      if (flights.get(key) === started) flights.delete(key);
    });
    flights.set(key, started);
    flight = started;
  }
  const shared = flight;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new FetchWaitTimeoutError(key, waitMs)), waitMs);
    shared.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}
