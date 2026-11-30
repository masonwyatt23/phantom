import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FETCH_BACKOFF_MAX_MS, FETCH_FRESH_MS, fetchBackoffMs, fetchOrigin, readSelfUpdateStatus, resetFetchOriginState, type SelfUpdateDeps,
} from '../src/core/verse/self-update-status.js';

const NOW = Date.parse('2026-10-31T12:00:00Z');
function fixture(over: SelfUpdateDeps = {}): SelfUpdateDeps {
  return {
    repoRoot: () => '/fixture', readPackageVersion: () => '1.2.3',
    statFetchHead: () => new Date(NOW - 1000), now: () => NOW,
    runGit: async (args) => ({ code: 0, stdout: args[0] === 'status' ? ''
      : args[0] === 'rev-list' ? '0\t3' : args[0] === 'show' ? '2026-10-30T12:00:00Z'
      : args.includes('--abbrev-ref') ? 'master' : 'a'.repeat(40) }),
    ...over,
  };
}

describe('self update status', () => {
  beforeEach(() => resetFetchOriginState());
  it('reports clean and behind with process facts and no paths', async () => {
    const status = await readSelfUpdateStatus(fixture());
    expect(status).toMatchObject({ sourceState: 'healthy', installedVersion: '1.2.3', repoRoot: true,
      behind: 3, ahead: 0, dirty: false, canFastForward: true, lastFetchAt: new Date(NOW - 1000).toISOString() });
    expect(status.pid).toBe(process.pid);
    expect(status.uptimeSeconds).toBeGreaterThan(0);
    expect(Number.isFinite(Date.parse(status.processStartedAt))).toBe(true);
    expect(JSON.stringify(status)).not.toContain('/fixture');
  });
  it('refuses fast forward for a dirty tree', async () => {
    const base = fixture();
    const status = await readSelfUpdateStatus(fixture({ runGit: async (args, cwd) =>
      args[0] === 'status' ? { code: 0, stdout: ' M file' } : base.runGit!(args, cwd) }));
    expect(status.canFastForward).toBe(false);
  });
  it.each(['reject', 'exit', 'malformed'])('isolates a rev-list failure: %s', async (mode) => {
    const base = fixture();
    const status = await readSelfUpdateStatus(fixture({ runGit: async (args, cwd) => {
      if (args[0] !== 'rev-list') return base.runGit!(args, cwd);
      if (mode === 'reject') throw new Error('/private/path');
      return { code: mode === 'exit' ? 1 : 0, stdout: 'bad' };
    } }));
    expect(status).toMatchObject({ sourceState: 'degraded', ahead: null, behind: null,
      canFastForward: null, headSha: 'a'.repeat(40), dirty: false });
  });
  it.each(['rev-parse', 'show', 'status'])('isolates a failed %s probe', async (command) => {
    const base = fixture();
    const status = await readSelfUpdateStatus(fixture({ runGit: async (args, cwd) =>
      args[0] === command ? { code: 1, stdout: '/private/path' } : base.runGit!(args, cwd) }));
    expect(status.sourceState).toBe('degraded');
    expect(status.behind).toBe(3);
    if (command === 'status') expect(status.dirty).toBeNull();
    if (command === 'show') expect(status.headAt).toBeNull();
    if (command === 'rev-parse') expect(status.headSha).toBeNull();
    expect(JSON.stringify(status)).not.toContain('/private/path');
  });
  it.each(['1 3', '0 0'])('does not fast forward diverged or current HEAD (%s)', async (counts) => {
    const base = fixture();
    const status = await readSelfUpdateStatus(fixture({ runGit: async (args, cwd) =>
      args[0] === 'rev-list' ? { code: 0, stdout: counts } : base.runGit!(args, cwd) }));
    expect(status.canFastForward).toBe(false);
  });
  it('isolates failed metadata reads', async () => {
    const status = await readSelfUpdateStatus(fixture({
      readPackageVersion: () => { throw new Error('/private/package'); },
      statFetchHead: () => { throw new Error('/private/git'); },
    }));
    expect(status).toMatchObject({ sourceState: 'degraded', installedVersion: null, lastFetchAt: null, behind: 3 });
  });
  it('keeps process facts when no repository exists', async () => {
    const runGit = vi.fn();
    const status = await readSelfUpdateStatus(fixture({ repoRoot: () => null, runGit }));
    expect(status).toMatchObject({ sourceState: 'unavailable', repoRoot: false, headSha: null, pid: process.pid });
    expect(status.uptimeSeconds).toBeGreaterThan(0);
    expect(runGit).not.toHaveBeenCalled();
  });
  it('fetches only origin master and reports completion', async () => {
    const runGit = vi.fn(async () => ({ code: 0, stdout: '' }));
    expect(await fetchOrigin(fixture({ runGit }))).toEqual({
      ok: true, action: 'fetch', fetchedAt: new Date(NOW).toISOString(), reason: null,
    });
    expect(runGit).toHaveBeenCalledExactlyOnceWith(['fetch', '--quiet', 'origin', 'master'], '/fixture');
  });
  it.each(['exit', 'reject', 'no-root'])('reports fetch failure without diagnostics: %s', async (mode) => {
    const result = await fetchOrigin(fixture({
      repoRoot: () => mode === 'no-root' ? null : '/fixture',
      runGit: async () => { if (mode === 'reject') throw new Error('/private/path'); return { code: 1, stdout: '/remote' }; },
    }));
    expect(result).toMatchObject({ ok: false, fetchedAt: null });
    expect(JSON.stringify(result)).not.toMatch(/private|remote|fixture/);
  });
  describe('fetch coalescing and backoff', () => {
    it('shares one git fetch between concurrent callers', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const runGit = vi.fn(async () => { await gate; return { code: 0, stdout: '' }; });
      const calls = [1, 2, 3].map(() => fetchOrigin(fixture({ runGit })));
      release();
      const results = await Promise.all(calls);
      expect(runGit).toHaveBeenCalledTimes(1);
      expect(results.every((r) => r.ok)).toBe(true);
    });
    it('keeps repositories independent', async () => {
      const runGit = vi.fn(async () => ({ code: 0, stdout: '' }));
      await Promise.all([fetchOrigin(fixture({ runGit, repoRoot: () => '/a' })), fetchOrigin(fixture({ runGit, repoRoot: () => '/b' }))]);
      expect(runGit).toHaveBeenCalledTimes(2);
    });
    it('reuses a fresh success, then fetches again after it expires', async () => {
      let t = NOW;
      const runGit = vi.fn(async () => ({ code: 0, stdout: '' }));
      const deps = fixture({ runGit, now: () => t });
      await fetchOrigin(deps);
      t += FETCH_FRESH_MS - 1;
      await fetchOrigin(deps);
      expect(runGit).toHaveBeenCalledTimes(1);
      t += 1;
      const again = await fetchOrigin(deps);
      expect(runGit).toHaveBeenCalledTimes(2);
      expect(again.fetchedAt).toBe(new Date(t).toISOString());
    });
    it('backs off after failures with a doubling, capped delay', async () => {
      let t = NOW;
      const runGit = vi.fn(async () => ({ code: 1, stdout: '' }));
      const deps = fixture({ runGit, now: () => t });
      expect((await fetchOrigin(deps)).ok).toBe(false);
      expect((await fetchOrigin(deps)).ok).toBe(false); // inside backoff: no new git run
      expect(runGit).toHaveBeenCalledTimes(1);
      t += fetchBackoffMs(1);
      await fetchOrigin(deps);
      expect(runGit).toHaveBeenCalledTimes(2);
      t += fetchBackoffMs(2) - 1;
      await fetchOrigin(deps);
      expect(runGit).toHaveBeenCalledTimes(2);
      t += 1;
      await fetchOrigin(deps);
      expect(runGit).toHaveBeenCalledTimes(3);
      expect(fetchBackoffMs(50)).toBe(FETCH_BACKOFF_MAX_MS);
    });
    it('recovers after a failure and clears the backoff', async () => {
      let t = NOW;
      let code = 1;
      const runGit = vi.fn(async () => ({ code, stdout: '' }));
      const deps = fixture({ runGit, now: () => t });
      await fetchOrigin(deps);
      code = 0; t += fetchBackoffMs(1);
      expect((await fetchOrigin(deps)).ok).toBe(true);
      code = 1; t += FETCH_FRESH_MS;
      await fetchOrigin(deps);
      t += fetchBackoffMs(1); // failure count restarted at 1, not 2
      await fetchOrigin(deps);
      expect(runGit).toHaveBeenCalledTimes(4);
    });
    it('shares one failed attempt between concurrent callers without leaking detail', async () => {
      const runGit = vi.fn(async () => { throw new Error('/private/path'); });
      const results = await Promise.all([fetchOrigin(fixture({ runGit })), fetchOrigin(fixture({ runGit }))]);
      expect(runGit).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(results)).not.toMatch(/private/);
    });
  });
});
