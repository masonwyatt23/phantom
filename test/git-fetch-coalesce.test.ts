import { describe, expect, it } from 'vitest';
import { coalesceFetch, fetchKey, FetchWaitTimeoutError, type FetchFlights } from '../src/core/fleet/git-fetch-coalesce.js';
import { gitOnlyLanded } from '../src/core/fleet/landed-git-only.js';
import type { GitRunner } from '../src/core/verse/git-ops.js';

const deferred = <T>() => { let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

describe('coalesceFetch', () => {
  it('runs one fetch for overlapping requests and shares the result', async () => {
    const flights: FetchFlights = new Map(); const gate = deferred<string>(); let runs = 0;
    const run = () => { runs++; return gate.promise; };
    const all = Promise.all([1, 2, 3].map(() => coalesceFetch('repo', run, { flights })));
    gate.resolve('ok');
    expect(await all).toEqual(['ok', 'ok', 'ok']);
    expect(runs).toBe(1);
    expect(flights.size).toBe(0);
  });
  it('keeps different repositories and refs apart', async () => {
    const flights: FetchFlights = new Map(); let runs = 0;
    const run = async () => ++runs;
    await Promise.all([coalesceFetch(fetchKey('/a', ['x']), run, { flights }), coalesceFetch(fetchKey('/b', ['x']), run, { flights }),
      coalesceFetch(fetchKey('/a', ['y']), run, { flights })]);
    expect(runs).toBe(3);
  });
  it('recovers after a failed fetch: waiters see the failure, the next call retries', async () => {
    const flights: FetchFlights = new Map(); const gate = deferred<string>(); let runs = 0;
    const first = [coalesceFetch('r', () => { runs++; return gate.promise; }, { flights }), coalesceFetch('r', async () => 'unused', { flights })];
    const settled = Promise.allSettled(first);
    gate.reject(new Error('network down'));
    expect((await settled).map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(await coalesceFetch('r', async () => { runs++; return 'fresh'; }, { flights })).toBe('fresh');
    expect(runs).toBe(2);
  });
  it('recovers after a synchronous throw', async () => {
    const flights: FetchFlights = new Map();
    await expect(coalesceFetch('r', () => { throw new Error('boom'); }, { flights })).rejects.toThrow('boom');
    expect(await coalesceFetch('r', async () => 'ok', { flights })).toBe('ok');
  });
  it('bounds waiting without cancelling the running fetch', async () => {
    const flights: FetchFlights = new Map(); const gate = deferred<string>();
    const owner = coalesceFetch('r', () => gate.promise, { flights, waitMs: 1000 });
    await expect(coalesceFetch('r', async () => 'x', { flights, waitMs: 10 })).rejects.toBeInstanceOf(FetchWaitTimeoutError);
    gate.resolve('done');
    expect(await owner).toBe('done');
  });
});

describe('gitOnlyLanded fetch coordination', () => {
  const sha = 'a'.repeat(40);
  function runner(fetches: { n: number }, gate: Promise<void>, failFirst = false): GitRunner {
    return async (_bin, args) => {
      const cmd = args[0]; let code = 0;
      if (cmd === 'fetch') { const n = ++fetches.n; await gate; if (failFirst && n === 1) code = 1; }
      const stdout = cmd === 'rev-parse' ? (args[1] === '--is-shallow-repository' ? 'false' : sha) : cmd === 'for-each-ref' ? 'refs/heads/a\n' : cmd === 'rev-list' ? '0\n' : '';
      return { code, stdout, stderr: '', missing: false, timedOut: false, truncated: false };
    };
  }
  it('one fetch for overlapping sweeps of a repository, then recovery after a failure', async () => {
    const gate = deferred<void>(); const fetches = { n: 0 };
    const git = runner(fetches, gate.promise, true);
    const both = Promise.all([gitOnlyLanded({ git, fetch: true, repoDir: '/r-coalesce' }), gitOnlyLanded({ git, fetch: true, repoDir: '/r-coalesce' })]);
    await new Promise(r => setTimeout(r, 20)); gate.resolve();
    const [a, b] = await both;
    expect(fetches.n).toBe(1);
    expect([a.state, b.state]).toEqual(['unknown', 'unknown']);
    expect((await gitOnlyLanded({ git, fetch: true, repoDir: '/r-coalesce' })).state).toBe('ok');
    expect(fetches.n).toBe(2);
  });
});
