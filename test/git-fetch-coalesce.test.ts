import { describe, expect, it } from 'vitest';
import { coalesceFetch, FetchWaitError, pendingFetchCount } from '../src/core/git-fetch-coalesce.js';

const deferred = <T = string>() => {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

describe('coalesceFetch', () => {
  it('shares one run between concurrent identical callers', async () => {
    const d = deferred(); let runs = 0;
    const run = () => { runs++; return d.promise; };
    const all = Promise.all([1, 2, 3].map(() => coalesceFetch('/r1', 'a', run)));
    d.resolve('ok');
    expect(await all).toEqual(['ok', 'ok', 'ok']);
    expect(runs).toBe(1);
    expect(pendingFetchCount()).toBe(0);
  });

  it('never overlaps different fetches in one repo, but lets other repos run', async () => {
    const a = deferred(); let activeA = false; let overlap = false;
    const first = coalesceFetch('/r2', 'a', () => { activeA = true; return a.promise.finally(() => { activeA = false; }); });
    const second = coalesceFetch('/r2', 'b', async () => { overlap = activeA; return 'b'; });
    const other = await coalesceFetch('/r3', 'a', async () => 'other');
    expect(other).toBe('other');
    a.resolve('a');
    expect(await first).toBe('a'); expect(await second).toBe('b');
    expect(overlap).toBe(false);
  });

  it('propagates a failure to every joined caller, then recovers on the next call', async () => {
    const d = deferred(); let runs = 0;
    const joined = [coalesceFetch('/r4', 'a', () => { runs++; return d.promise; }), coalesceFetch('/r4', 'a', () => { runs++; return d.promise; })];
    d.reject(new Error('network down'));
    for (const p of joined) await expect(p).rejects.toThrow('network down');
    expect(runs).toBe(1);
    await expect(coalesceFetch('/r4', 'a', async () => 'recovered')).resolves.toBe('recovered');
    expect(pendingFetchCount()).toBe(0);
  });

  it('a failed fetch does not block a queued different fetch', async () => {
    const d = deferred();
    const bad = coalesceFetch('/r5', 'a', () => d.promise);
    const good = coalesceFetch('/r5', 'b', async () => 'fine');
    d.reject(new Error('boom'));
    await expect(bad).rejects.toThrow('boom');
    await expect(good).resolves.toBe('fine');
  });

  it('bounds the wait without killing the shared fetch', async () => {
    const d = deferred();
    const patient = coalesceFetch('/r6', 'a', () => d.promise);
    const impatient = coalesceFetch('/r6', 'a', () => d.promise, { waitMs: 10 });
    await expect(impatient).rejects.toBeInstanceOf(FetchWaitError);
    d.resolve('late');
    await expect(patient).resolves.toBe('late');
  });

  it('stops waiting when aborted, and when already aborted', async () => {
    const d = deferred(); const ctl = new AbortController();
    const waiting = coalesceFetch('/r7', 'a', () => d.promise, { signal: ctl.signal });
    ctl.abort();
    await expect(waiting).rejects.toThrow(/aborted/);
    await expect(coalesceFetch('/r7', 'a', () => d.promise, { signal: ctl.signal })).rejects.toBeInstanceOf(FetchWaitError);
    d.resolve('x');
  });
});

describe('readPrDiff uses the shared fetch', () => {
  it('fetches the base once for concurrent diffs of one checkout, and retries after a failure', async () => {
    const { readPrDiff } = await import('../src/core/verse/agents/checks.js');
    const sha = 'a'.repeat(40);
    const calls: string[][] = [];
    let failFetch = true;
    const gate = deferred<void>();
    const run = async (_bin: string, args: readonly string[]) => {
      const verb = args.find(a => ['fetch', 'cat-file', 'merge-base', 'diff'].includes(a))!;
      calls.push([...args]);
      if (verb === 'fetch') { await gate.promise; return { code: failFetch ? 128 : 0, stdout: '', stderr: '', timedOut: false, truncated: false, missing: false }; }
      return { code: 0, stdout: verb === 'merge-base' ? `${sha}\n` : '', stderr: '', timedOut: false, truncated: false, missing: false };
    };
    const fetches = () => calls.filter(c => c.includes('fetch')).length;
    const pr = { headSha: sha, baseRef: 'main' };
    const failing = [readPrDiff('/repo-x', pr, run), readPrDiff('/repo-x', pr, run)];
    gate.resolve();
    for (const p of failing) await expect(p).rejects.toThrow('git fetch failed');
    expect(fetches()).toBe(1);
    failFetch = false;
    await expect(readPrDiff('/repo-x', pr, run)).resolves.toEqual({ paths: [], patch: '' });
    expect(fetches()).toBe(2);
  });
});
