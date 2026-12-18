/** RQ-PHX-SLACKOWNERSBOUND1218S22: default owners reply keeps existing evidence when one surface stalls. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownerStatusReply, defaultOwnersReply } from '../src/core/agents/owner-status-reply.js';
import { SURFACES, type SurfaceOwnerReport } from '../src/core/fleet/surface-owner.js';

const NOW = new Date('2026-12-18T13:18:00.000Z');
const ASOF = NOW.toISOString();
const SURFACE_NAMES = Object.keys(SURFACES);
const HUNG_SURFACE = SURFACE_NAMES[0]!;
const HEALTHY_SURFACE = SURFACE_NAMES[1]!;
const OTHER_SURFACES = SURFACE_NAMES.filter(surface => surface !== HUNG_SURFACE && surface !== HEALTHY_SURFACE);

const report = (surface: string, owner = 'fake-owner'): SurfaceOwnerReport => ({
  schemaVersion: 1,
  authority: 'none',
  surface,
  asOf: ASOF,
  owner,
  ownerSource: 'advisory-claim',
  liveClaims: [{ id: `claim-${surface}`, agent: owner, expiresInSeconds: 90 }],
  lastLanded: { jobId: `RQ-${surface.toUpperCase()}`, pr: 7, date: '2026-12-17T00:00:00.000Z', path: `fake/${surface}.ts` },
  scannedPaths: [`fake/${surface}.ts`],
  reasons: [],
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('defaultOwnersReply reader deadlines', () => {
  it('returns UNKNOWN timeout for one hung surface while preserving completed owner evidence', async () => {
    vi.useFakeTimers();
    const answer = defaultOwnersReply(NOW, {
      deadlineMs: 1500,
      read: surface => {
        if (surface === HUNG_SURFACE) return new Promise<SurfaceOwnerReport | null>(() => {});
        if (surface === HEALTHY_SURFACE) return Promise.resolve(report(surface, 'steady-agent'));
        return Promise.resolve(null);
      },
    });
    await vi.advanceTimersByTimeAsync(1500);
    const text = await answer;
    expect(text).toContain(`${HUNG_SURFACE}: UNKNOWN (coordination ledger: ownership read timeout)`);
    expect(text).toContain(`${HEALTHY_SURFACE}: steady-agent (advisory claim, expires in 2m)`);
    for (const surface of OTHER_SURFACES) expect(text).toContain(`${surface}: UNKNOWN (coordination ledger: missing or unreadable)`);
  });

  it('degrades synchronous throws and rejections for only their own surfaces', async () => {
    const syncThrowSurface = HUNG_SURFACE;
    const rejectionSurface = HEALTHY_SURFACE;
    const text = await defaultOwnersReply(NOW, {
      read: surface => {
        if (surface === syncThrowSurface) throw new Error('sync fake failure');
        if (surface === rejectionSurface) return Promise.reject(new Error('async fake failure'));
        return Promise.resolve(report(surface, 'good-agent'));
      },
    });
    expect(text).toContain(`${syncThrowSurface}: UNKNOWN (coordination ledger: missing or unreadable)`);
    expect(text).toContain(`${rejectionSurface}: UNKNOWN (coordination ledger: missing or unreadable)`);
    for (const surface of OTHER_SURFACES) expect(text).toContain(`${surface}: good-agent (advisory claim, expires in 2m)`);
  });

  it('does not emit unhandled rejections or mutate after a late rejection settles', async () => {
    vi.useFakeTimers();
    let rejectLate!: (error: Error) => void;
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);
    const answer = defaultOwnersReply(NOW, {
      deadlineMs: 10,
      read: surface => {
        if (surface === HUNG_SURFACE) return new Promise<SurfaceOwnerReport | null>((_, reject) => { rejectLate = reject; });
        return Promise.resolve(report(surface, 'good-agent'));
      },
    });
    await vi.advanceTimersByTimeAsync(10);
    const text = await answer;
    rejectLate(new Error('late fake failure'));
    await vi.runAllTimersAsync();
    await Promise.resolve();
    expect(text).toContain(`${HUNG_SURFACE}: UNKNOWN (coordination ledger: ownership read timeout)`);
    expect(unhandled).not.toHaveBeenCalled();
    process.removeListener('unhandledRejection', unhandled);
  });

  it('clears timers on settlement and keeps the owners compose path', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.fn(globalThis.clearTimeout);
    const setTimeoutSpy = vi.fn(globalThis.setTimeout);
    const owners = vi.fn((date: Date) => defaultOwnersReply(date, {
      deadlineMs: 1500,
      setTimeout: setTimeoutSpy,
      clearTimeout: clearTimeoutSpy,
      read: surface => Promise.resolve(report(surface, 'owned-agent')),
    }));
    const reply = ownerStatusReply({ owners });
    const text = await reply.compose('fake-root', NOW, 'owners');
    expect(text.startsWith(`Phantom owners, as of ${ASOF}`)).toBe(true);
    expect(text).toContain(`${HUNG_SURFACE}: owned-agent (advisory claim, expires in 2m)`);
    expect(owners).toHaveBeenCalledOnce();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(SURFACE_NAMES.length);
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(SURFACE_NAMES.length);
  });
});
