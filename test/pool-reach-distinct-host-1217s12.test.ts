import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPoolReach } from '../src/cli/fleet-pool-reach.js';
import { joinPoolReach, type PoolReachDeps } from '../src/core/fleet/pool-reach.js';
import type { TailnetPeer, TailnetPeers, TailnetPeersDeps } from '../src/core/fleet/tailnet-peers.js';
import type { PoolConfig } from '../src/core/drive/nodes/pool-host.js';

const T1 = Date.parse('2026-12-17T12:00:00.000Z');
const AS_OF = '2026-12-17T12:00:00.000Z';
const DUPLICATE = 'pool: primary and backup resolve to the same computer';
const NOT_INDEPENDENT = 'the backup is not an independent host';

const CONFIG: PoolConfig = {
  role: 'worker', primary: 'mac-a', backup: 'mac-b', owner: 'fake-owner', node: 'fake-node',
};

function peer(name: string): TailnetPeer {
  return { name, os: 'macOS', online: true, lastSeen: '2026-12-17T11:59:00.000Z', ageSeconds: 60 };
}

function tailnet(peers: TailnetPeer[], over: Partial<TailnetPeers> = {}): TailnetPeers {
  return { asOf: AS_OF, self: 'mac-self', peers, reasons: [], ...over };
}

function record(name: string): Record<string, unknown> {
  return { HostName: name, OS: 'macOS', Online: true, LastSeen: '2026-12-17T11:59:00.000Z' };
}

function deps(config: PoolConfig, records: Record<string, unknown>, self = 'mac-self'): PoolReachDeps {
  const peers: TailnetPeersDeps = {
    now: () => new Date(T1),
    homeDir: () => '/fake/home',
    exec: () => JSON.stringify({ BackendState: 'Running', Self: { HostName: self }, Peer: records }),
  };
  return { readConfig: () => config, peers };
}

afterEach(() => vi.restoreAllMocks());

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  return { out, err };
}

async function run(poolDeps: PoolReachDeps, args: string[]) {
  const io = capture();
  const code = await cmdFleetPoolReach(args, poolDeps);
  expect(io.err).toEqual([]);
  return { code, out: io.out.join('\n') };
}

describe('joinPoolReach cross-slot identity', () => {
  it('flags identical primary and backup aliases resolving to one peer', () => {
    const config = { ...CONFIG, primary: 'mac-box', backup: 'mac-box' };
    const result = joinPoolReach(config, null, tailnet([peer('mac-box')]));
    expect(result.hosts.every(host => host.matched === 'mac-box')).toBe(true);
    expect(result.reasons).toContain(
      `pool: primary and backup resolve to the same computer (mac-box); ${NOT_INDEPENDENT}`);
  });

  it('flags case variants of one peer name', () => {
    const result = joinPoolReach({ ...CONFIG, primary: 'MAC-BOX', backup: 'mac-box' }, null, tailnet([peer('Mac-Box')]));
    expect(result.reasons.some(r => r.startsWith(DUPLICATE))).toBe(true);
  });

  it('flags a short alias and its full DNS spelling resolving to one peer', () => {
    const config = { ...CONFIG, primary: 'mac-box', backup: 'mac-box.tail-fake.ts.net' };
    const result = joinPoolReach(config, null, tailnet([peer('mac-box.tail-fake.ts.net')]));
    expect(result.hosts.every(host => host.matched === 'mac-box.tail-fake.ts.net')).toBe(true);
    expect(result.reasons.some(r => r.startsWith(DUPLICATE))).toBe(true);
  });

  it('flags both slots naming this computer', () => {
    const config = { ...CONFIG, primary: 'mac-self', backup: 'mac-self.tail-fake.ts.net' };
    const result = joinPoolReach(config, null, tailnet([], { self: 'mac-self.tail-fake.ts.net' }));
    expect(result.hosts.every(host => host.isSelf && host.matched === 'mac-self.tail-fake.ts.net')).toBe(true);
    expect(result.reasons.some(r => r.startsWith(DUPLICATE))).toBe(true);
  });

  it('leaves two genuinely distinct online peers unflagged', () => {
    const result = joinPoolReach(CONFIG, null, tailnet([peer('mac-a'), peer('mac-b')]));
    expect(result.reasons).toEqual([]);
    expect(result.hosts.map(host => host.matched)).toEqual(['mac-a', 'mac-b']);
  });

  it('never infers identity from equal first labels on different domains', () => {
    const config = { ...CONFIG, primary: 'mac-a.tail-one.net', backup: 'mac-a.tail-two.net' };
    const result = joinPoolReach(config, null, tailnet([peer('mac-a.tail-one.net'), peer('mac-a.tail-two.net')]));
    expect(result.reasons).toEqual([]);
  });

  it('never turns an ambiguous match into a duplicate claim', () => {
    const result = joinPoolReach(CONFIG, null, tailnet([
      peer('mac-a'), peer('mac-b'), peer('mac-b.tail-fake.ts.net'),
    ]));
    expect(result.reasons).toContain('backup: mac-b matches 2 tailnet peers');
    expect(result.reasons.some(r => r.startsWith(DUPLICATE))).toBe(false);
  });
});

describe('cmdFleetPoolReach distinct-host verdict', () => {
  it('exits 1 in text and JSON when both slots resolve to the same peer', async () => {
    const same = { ...CONFIG, primary: 'mac-box', backup: 'mac-box.tail-fake.ts.net' };
    const d = deps(same, { 'nodekey:a': record('mac-box.tail-fake.ts.net') });
    const text = await run(d, []);
    const json = await run(d, ['--json']);
    expect(text.code).toBe(1);
    expect(json.code).toBe(1);
    expect(text.out).toContain(`reason: ${DUPLICATE} (mac-box.tail-fake.ts.net); ${NOT_INDEPENDENT}`);
    const report = JSON.parse(json.out) as ReturnType<typeof joinPoolReach>;
    expect(report.reasons.some(r => r.startsWith(DUPLICATE) && r.endsWith(NOT_INDEPENDENT))).toBe(true);
    expect(report.hosts.every(host => host.online === true)).toBe(true);
  });

  it('exits 1 in both modes when both slots name this computer', async () => {
    const same = { ...CONFIG, primary: 'mac-self', backup: 'MAC-SELF' };
    const d = deps(same, {}, 'mac-self');
    expect((await run(d, [])).code).toBe(1);
    expect((await run(d, ['--json'])).code).toBe(1);
  });

  it('keeps exit 0 in both modes for two distinct online peers', async () => {
    const d = deps(CONFIG, { 'nodekey:a': record('mac-a'), 'nodekey:b': record('mac-b') });
    const text = await run(d, []);
    const json = await run(d, ['--json']);
    expect(text.code).toBe(0);
    expect(json.code).toBe(0);
    const report = JSON.parse(json.out) as ReturnType<typeof joinPoolReach>;
    expect(report.reasons).toEqual([]);
  });

  it('keeps exit 1 with only the ambiguity reason when identity is unproven', async () => {
    const d = deps(CONFIG, { 'nodekey:a': record('mac-a'), 'nodekey:b': record('mac-b'), 'nodekey:c': record('mac-b.tail-fake.ts.net') });
    const json = await run(d, ['--json']);
    expect(json.code).toBe(1);
    const report = JSON.parse(json.out) as ReturnType<typeof joinPoolReach>;
    expect(report.reasons).toContain('backup: mac-b matches 2 tailnet peers');
    expect(report.reasons.some(r => r.startsWith(DUPLICATE))).toBe(false);
  });
});
