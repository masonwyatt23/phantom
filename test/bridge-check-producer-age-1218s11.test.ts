import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetBridgeCheck } from '../src/cli/fleet-bridge-check.js';
import { STALE_AFTER_SECONDS } from '../src/core/fleet/runtime-identity.js';
import { readFleetBridgeCheck, type FleetBridgeCheckDeps } from '../src/mcp/fleet-bridge-check.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const stamp = (ms: number) => new Date(ms).toISOString();
const fixture = (asOf: unknown, now: () => number = () => NOW): FleetBridgeCheckDeps => ({
  now,
  runtime: async () => ({ host: 'fake-host', asOf, lastFleetStateRead: { ageSeconds: 0 } }),
  claims: () => ({ state: 'known', claims: [] }),
  peers: () => ({ status: 'ok' }),
});

afterEach(() => vi.restoreAllMocks());

describe('bridge runtime producer age', () => {
  it('blocks an old cached observation and reports structured evidence through the CLI', async () => {
    const deps = fixture(stamp(NOW - 2 * 60 * 60 * 1000));
    const result = await readFleetBridgeCheck(deps);
    expect(result).toMatchObject({ verdict: 'BLOCKED', missing: ['runtime.fleet-state-stale'],
      runtime: { reason: 'fleet-state-stale', lastFleetStateRead: { ageSeconds: 7200 } } });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetBridgeCheck(['--json'], deps)).toBe(3);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ verdict: 'BLOCKED',
      missing: ['runtime.fleet-state-stale'], runtime: { reason: 'fleet-state-stale' } });
  });

  it('accepts a fresh observation and retains omitted timestamp compatibility', async () => {
    expect(await readFleetBridgeCheck(fixture(stamp(NOW - 10_001)))).toMatchObject({ verdict: 'READY',
      missing: [], runtime: { lastFleetStateRead: { ageSeconds: 11 } } });
    const deps = fixture(undefined);
    expect(await readFleetBridgeCheck(deps)).toMatchObject({ verdict: 'READY', missing: [] });
  });

  it('blocks when age crosses the threshold while a peer waits', async () => {
    let clock = NOW;
    const deps = fixture(stamp(NOW - STALE_AFTER_SECONDS * 1000), () => clock);
    deps.peers = async () => { clock += 1; return { status: 'ok' }; };
    expect(await readFleetBridgeCheck(deps)).toMatchObject({ verdict: 'BLOCKED',
      missing: ['runtime.fleet-state-stale'], runtime: { lastFleetStateRead: { ageSeconds: STALE_AFTER_SECONDS + 1 } } });
  });

  it.each(['invalid', stamp(NOW + 1), null])('blocks contradictory explicit timestamp %s', async asOf => {
    expect(await readFleetBridgeCheck(fixture(asOf))).toMatchObject({ verdict: 'BLOCKED',
      missing: ['runtime.fleet-state'], runtime: { reason: 'fleet-state-unreadable' } });
  });
});
