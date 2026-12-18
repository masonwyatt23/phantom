import { describe, expect, it } from 'vitest';
import { buildDotEvidencePacket, type DotEvidenceDeps } from '../src/core/comms/dot-evidence-packet.js';
import type { FleetClaim } from '../src/core/fleet/coordination.js';

const NOW = Date.parse('2026-12-18T03:00:00.000Z');
const live: FleetClaim = { id: 'receipt-1', repo: 'fake/repo', task: 'fake task', agent: 'fake-agent', claimedAt: NOW - 1000, expiresAt: NOW + 60_000 };

function deps(claims: FleetClaim[]): DotEvidenceDeps {
  return {
    now: () => new Date(NOW),
    readRuntime: () => ({ host: 'fake-host', platform: 'linux', asOf: new Date(NOW).toISOString(), installedVersion: '1', sourceVersion: '1', versionDrift: false,
      fleetState: { path: 'fake', mtime: new Date(NOW).toISOString(), ageSeconds: 0, stale: false }, tailnetName: 'fake-tail', reasons: [] }),
    readTailnet: () => ({ asOf: new Date(NOW).toISOString(), self: 'fake-tail', reasons: [], peers: [] }),
    readBoard: () => ({ schema: 'fleet.coordination.v1', state: 'known', claims, messages: [], proposals: [], expiredClaims: 0 }),
    readSlack: () => ({ asOf: new Date(NOW).toISOString(), rows: [], counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 }, sources: { journal: 'ok', sends: 'ok' } }),
    transport: { phantomToDot: 'fake', teammateTransport: 'fake', hostQualification: 'fake' }, bridgeOwner: () => 'fake-owner',
  };
}

describe('Dot claim evidence validity', () => {
  it.each([
    ['malformed expired receipt', { ...live, id: ' ', claimedAt: NOW - 2000, expiresAt: NOW - 1000 }],
    ['future claim', { ...live, claimedAt: NOW + 60_001, expiresAt: NOW + 120_000 }],
    ['reversed timestamps', { ...live, claimedAt: NOW - 1000, expiresAt: NOW - 2000 }],
    ['equal timestamps', { ...live, expiresAt: live.claimedAt }],
    ['nonfinite timestamp', { ...live, claimedAt: NaN }],
    ['unrepresentable timestamp', { ...live, expiresAt: 9e15 }],
    ...(['agent', 'repo', 'task'] as const).map(key => [`blank ${key}`, { ...live, [key]: '  ' }] as const),
  ])('rejects %s without affecting other sections', (_label, bad) => {
    const packet = buildDotEvidencePacket(deps([live, bad]));
    expect(packet.claims).toEqual({ state: 'unavailable' });
    expect(packet.missing).toEqual(['claims-store-unreadable']);
    expect(packet.runtime).toMatchObject({ host: 'fake-host' });
    expect(packet.tailnet).toMatchObject({ self: 'fake-tail' });
    expect(packet.slack).toMatchObject({ sources: { journal: 'ok', sends: 'ok' } });
  });

  it('keeps an empty known ledger healthy and filters a valid expired receipt', () => {
    expect(buildDotEvidencePacket(deps([])).claims).toEqual({ claims: [] });
    expect(buildDotEvidencePacket(deps([{ ...live, claimedAt: NOW - 2000, expiresAt: NOW - 1000 }])).claims).toEqual({ claims: [] });
  });

  it('reports a producer-shaped live receipt and accepts the skew boundary', () => {
    const packet = buildDotEvidencePacket(deps([live, { ...live, id: 'receipt-2', claimedAt: NOW + 60_000, expiresAt: NOW + 120_000 }]));
    expect(packet.claims).toMatchObject({ claims: [{ id: 'receipt-1', state: 'ASSIGNED' }, { id: 'receipt-2', state: 'ASSIGNED' }] });
    expect(packet.missing).toEqual([]);
  });

  it('sanitizes source errors', () => {
    const input = deps([]);
    input.readBoard = () => { throw new Error('private source error'); };
    const packet = buildDotEvidencePacket(input);
    expect(packet.claims).toEqual({ state: 'unavailable' });
    expect(packet.missing).toEqual(['claims-store-unreadable']);
    expect(JSON.stringify(packet)).not.toContain('private source error');
  });
});
