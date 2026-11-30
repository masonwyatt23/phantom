/** Read-only fence verdict: only a provably gone owner releases install; all else holds. */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectResourceQuotaRefreshFenceOwner } from '../src/core/resources/quota-refresh-lease.js';
import { canonical, digest } from '../src/core/universe/artifacts.js';

const BOOT = { machineDigest: 'a'.repeat(64), bootId: '11111111-2222-4333-8444-555555555555' };
vi.mock('../src/core/resources/native-boot-identity.js', () => ({
  readNativeBootIdentity: () => ({ machineDigest: 'a'.repeat(64), bootId: '11111111-2222-4333-8444-555555555555' }),
}));

const TOKEN = '66666666-7777-4888-8999-aaaaaaaaaaaa';
let base: string; let root: string;
const pendingPath = () => join(root, '.resource-quota-refresh-pending.json');
const lockPath = () => join(root, '.resource-quota-refresh.lock');
const activityPath = () => join(root, '.resource-quota-refresh-activity.json');
const priv = (path: string, value: unknown) => { writeFileSync(path, JSON.stringify(value) + '\n', { mode: 0o600 }); chmodSync(path, 0o600); };
/** A pid the kernel has reaped: signal 0 answers ESRCH. */
function deadPid(): number { return spawnSync(process.execPath, ['-e', '']).pid!; }
function marker(ownerPid: number, bootId = BOOT.bootId) {
  return { schemaVersion: 3, scope: 'codex-native-metadata', state: 'pending', startedAt: new Date(0).toISOString(),
    bootIdentity: { machineDigest: BOOT.machineDigest, bootId }, ownerToken: TOKEN, ownerPid };
}
function fence(ownerPid: number, opts: { bootId?: string; lock?: boolean; activity?: boolean } = {}) {
  const value = marker(ownerPid, opts.bootId); priv(pendingPath(), value);
  if (opts.lock !== false) priv(lockPath(), { pid: ownerPid, token: TOKEN, startRef: 'x', startRefVerified: true, startRefSource: 'ps-lstart' });
  if (opts.activity !== false) {
    const stat = lstatSync(pendingPath(), { bigint: true });
    priv(activityPath(), { schemaVersion: 1, ownerToken: TOKEN, markerDigest: digest(canonical(value)),
      pending: { dev: stat.dev.toString(), ino: stat.ino.toString() }, sequence: 0, reservations: [] });
  }
}
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'ashlr-fence-owner-'))); root = join(base, 'ledger'); mkdirSync(root, { mode: 0o700 }); chmodSync(root, 0o700); });
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe.runIf(process.platform !== 'win32')('inspectResourceQuotaRefreshFenceOwner', () => {
  it('reports an empty ledger absent', () => expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('absent'));
  it('reports a same-boot dead owner with matching settled activity as owner-gone, without touching the fence', () => {
    fence(deadPid());
    const before = lstatSync(pendingPath(), { bigint: true });
    expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('owner-gone');
    expect(lstatSync(pendingPath(), { bigint: true }).ctimeNs).toBe(before.ctimeNs);
    expect(lstatSync(lockPath()).isFile()).toBe(true);
  });
  it('reports a prior-boot fence owner-gone even without activity evidence', () => {
    fence(deadPid(), { bootId: '99999999-2222-4333-8444-555555555555', activity: false });
    expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('owner-gone');
  });
  it('holds while the marker owner is live', () => {
    fence(process.pid); expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('held');
  });
  it('holds while only the lock owner is live', () => {
    fence(deadPid()); priv(lockPath(), { pid: process.pid, token: TOKEN, startRef: 'x', startRefVerified: true, startRefSource: 'ps-lstart' });
    expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('held');
  });
  it('holds when lock and marker disagree on owner', () => {
    fence(deadPid()); priv(lockPath(), { pid: deadPid(), token: TOKEN, startRef: 'x', startRefVerified: true, startRefSource: 'ps-lstart' });
    expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('held');
  });
  it('holds a same-boot fence without matching activity evidence', () => {
    fence(deadPid(), { activity: false }); expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('held');
  });
  it('holds a same-boot fence with unsettled reservations', () => {
    const pid = deadPid(); fence(pid);
    const value = JSON.parse(JSON.stringify(marker(pid)));
    const stat = lstatSync(pendingPath(), { bigint: true });
    priv(activityPath(), { schemaVersion: 2, ownerToken: TOKEN, markerDigest: digest(canonical(value)),
      pending: { dev: stat.dev.toString(), ino: stat.ino.toString() }, sequence: 1,
      reservations: [{ id: '77777777-7777-4777-8777-777777777777', phase: 'preparing', pgid: null }] });
    expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('held');
  });
  it.each([
    ['legacy v1 marker', () => priv(pendingPath(), { schemaVersion: 1, scope: 'codex-native-metadata', state: 'pending', startedAt: new Date(0).toISOString() })],
    ['malformed marker', () => writeFileSync(pendingPath(), '{bad', { mode: 0o600 })],
    ['group-readable marker', () => { fence(deadPid()); chmodSync(pendingPath(), 0o640); }],
    ['lock without marker but live owner', () => priv(lockPath(), { pid: process.pid, token: TOKEN, startRef: 'x', startRefVerified: true, startRefSource: 'ps-lstart' })],
    ['malformed lock', () => writeFileSync(lockPath(), 'nope', { mode: 0o600 })],
  ])('holds for %s', (_name, setup) => { setup(); expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('held'); });
  it('holds for a relative or non-private root', () => {
    expect(inspectResourceQuotaRefreshFenceOwner('ledger')).toBe('held');
    chmodSync(root, 0o755); expect(inspectResourceQuotaRefreshFenceOwner(root)).toBe('held');
  });
});
