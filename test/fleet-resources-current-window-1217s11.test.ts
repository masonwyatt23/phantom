/** fleet-resources-current-window-1217s11.test.ts — `ashlr fleet resources
 * --require-current-window`: a currentWindow receipt judged once at the read
 * time requires each listed lane's measured used_frac and a reset still ahead
 * of it; failures keep the recorded measurement. Real cmdFleetResources with
 * injected readers and a fixed clock; plainly fake lane labels only. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetResources, FLEET_RESOURCES_SCHEMA, type FleetResourcesView } from '../src/cli/fleet-resources.js';

const NOW = new Date('2026-12-17T12:00:00.000Z');
const FUTURE = '2026-12-18T00:00:00.000Z';
const PAST = '2026-12-16T00:00:00.000Z';
const EPOCH_FUTURE = Math.floor(Date.parse(FUTURE) / 1000);

afterEach(() => vi.restoreAllMocks());

const lane = (target = 2) => ({ target, floor: 0, ceiling: 12, held: false });

function files(slots: unknown, resources?: unknown): Map<string, string> {
  const map = new Map<string, string>();
  map.set('slots.json', typeof slots === 'string' ? slots : JSON.stringify(slots));
  if (resources !== undefined) map.set('resources.json', typeof resources === 'string' ? resources : JSON.stringify(resources));
  return map;
}

async function run(fileMap: Map<string, string>, args: string[] = ['--require-current-window', '--json']) {
  const read = vi.fn(async (path: string) => {
    const text = fileMap.get(path.split('/').pop()!);
    if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return text;
  });
  const logs: string[] = [];
  const errs: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => { logs.push(String(msg)); });
  vi.spyOn(console, 'error').mockImplementation((msg?: unknown) => { errs.push(String(msg)); });
  const code = await cmdFleetResources(args, { read, now: () => NOW });
  return { code, out: logs.join('\n'), err: errs.join('\n'), read };
}

const view = (out: string): FleetResourcesView => JSON.parse(out) as FleetResourcesView;

describe('fleet resources --require-current-window', () => {
  it('emits a satisfied receipt when every listed reset is ahead, preserving the usage report', async () => {
    const { code, out } = await run(files(
      { devin: lane(2), codex: lane(1) },
      { devin: { used_frac: 0.25, reset_at: FUTURE }, codex: { used_frac: 1, reset_at: FUTURE } },
    ));
    expect(code).toBe(0);
    const report = view(out);
    expect(report).toMatchObject({ schema: FLEET_RESOURCES_SCHEMA, readOnly: true, generatedAt: NOW.toISOString() });
    expect(report.currentWindow).toEqual({
      evaluatedAt: NOW.toISOString(), satisfied: true,
      lanes: [
        { lane: 'devin', resetAt: FUTURE, satisfied: true, reason: 'measured_current_window' },
        { lane: 'codex', resetAt: FUTURE, satisfied: true, reason: 'measured_current_window' },
      ],
    });
    expect(report.lanes).toEqual([
      { lane: 'devin', target: 2, usedFrac: 0.25, resetAt: FUTURE, status: 'ok' },
      { lane: 'codex', target: 1, usedFrac: 1, resetAt: FUTURE, status: 'skipped' },
    ]);
  });

  it('fails lanes whose reset passed or lands exactly on the read time, keeping the measurement', async () => {
    for (const reset of [PAST, NOW.toISOString()]) {
      const { code, out } = await run(files({ devin: lane(2) }, { devin: { used_frac: 0.25, reset_at: reset } }));
      expect(code).toBe(1);
      const report = view(out);
      expect(report.currentWindow).toEqual({
        evaluatedAt: NOW.toISOString(), satisfied: false,
        lanes: [{ lane: 'devin', resetAt: new Date(reset).toISOString(), satisfied: false, reason: 'reset_passed' }],
      });
      expect(report.lanes[0]).toMatchObject({ usedFrac: 0.25, resetAt: reset, status: 'ok' });
    }
  });

  it('fails lanes with a missing, null or unparseable reset', async () => {
    for (const entry of [{ used_frac: 0.25 }, { used_frac: 0.25, reset_at: null }, { used_frac: 0.25, reset_at: 'not-a-date' }]) {
      const { code, out } = await run(files({ devin: lane(2) }, { devin: entry }));
      expect(code).toBe(1);
      expect(view(out).currentWindow?.lanes[0]).toEqual({ lane: 'devin', resetAt: null, satisfied: false, reason: 'reset_unknown' });
    }
  });

  it('requires a measured finite nonnegative used_frac: zero passes, unknown usage fails', async () => {
    const zero = await run(files({ devin: lane(2) }, { devin: { used_frac: 0, reset_at: FUTURE } }));
    expect(zero.code).toBe(0);
    expect(view(zero.out).currentWindow?.lanes[0]).toMatchObject({ satisfied: true, reason: 'measured_current_window' });
    for (const resources of [{}, { devin: {} }, { devin: { used_frac: 'bad' } }, { devin: { used_frac: -0.5, reset_at: FUTURE } }]) {
      const { code, out } = await run(files({ devin: lane(2) }, resources));
      expect(code).toBe(1);
      expect(view(out).currentWindow?.lanes[0]).toMatchObject({ satisfied: false, reason: 'usage_unknown' });
    }
  });

  it('fails empty selections and missing or unreadable sources', async () => {
    const empty = await run(files({}, {}));
    expect(empty.code).toBe(1);
    expect(view(empty.out).currentWindow).toMatchObject({ satisfied: false, lanes: [] });
    for (const fileMap of [new Map<string, string>(), files('{broken', {})]) {
      const { code, out } = await run(fileMap);
      expect(code).toBe(1);
      expect(view(out).currentWindow?.satisfied).toBe(false);
    }
    const brokenResources = await run(files({ devin: lane(2) }, '{oops'));
    expect(brokenResources.code).toBe(1);
    expect(view(brokenResources.out).currentWindow?.lanes[0]).toMatchObject({ satisfied: false, reason: 'usage_unknown' });
  });

  it('judges only the --lane selection and fails an unknown one with empty evidence', async () => {
    const picked = await run(files(
      { devin: lane(2), codex: lane(2) },
      { devin: { used_frac: 0.5, reset_at: FUTURE }, codex: { used_frac: 0.9, reset_at: PAST } },
    ), ['--lane', 'devin', '--require-current-window', '--json']);
    expect(picked.code).toBe(0);
    expect(view(picked.out).currentWindow).toEqual({
      evaluatedAt: NOW.toISOString(), satisfied: true,
      lanes: [{ lane: 'devin', resetAt: FUTURE, satisfied: true, reason: 'measured_current_window' }],
    });
    const absent = await run(files({ devin: lane(2) }, { devin: { used_frac: 0.5, reset_at: FUTURE } }),
      ['--lane', 'absent', '--require-current-window', '--json']);
    expect(absent.code).toBe(1);
    const report = view(absent.out);
    expect(report.selection).toEqual({ lane: 'absent', matched: false });
    expect(report.currentWindow).toMatchObject({ satisfied: false, lanes: [] });
  });

  it('normalizes a numeric epoch-second reset through the same projection', async () => {
    const { code, out } = await run(files({ devin: lane(2) }, { devin: { used_frac: 0.5, reset_at: EPOCH_FUTURE } }));
    expect(code).toBe(0);
    expect(view(out).currentWindow?.lanes[0]).toEqual({
      lane: 'devin', resetAt: new Date(EPOCH_FUTURE * 1000).toISOString(), satisfied: true, reason: 'measured_current_window',
    });
  });

  it('leaves the legacy invocation unchanged: no currentWindow key, same shape and exit', async () => {
    const { code, out } = await run(files({ devin: lane(2) }, { devin: { used_frac: 0.5, reset_at: PAST } }), ['--json']);
    expect(code).toBe(0);
    const report = view(out);
    expect(Object.keys(report).sort()).toEqual(['generatedAt', 'lanes', 'readOnly', 'resources', 'schema', 'slots', 'unseenLanes']);
    expect(report.lanes[0]).toMatchObject({ lane: 'devin', usedFrac: 0.5, resetAt: PAST, status: 'ok' });
  });

  it('refuses a duplicated flag before any read and documents the flag and its limit in help', async () => {
    for (const args of [
      ['--require-current-window', '--require-current-window'],
      ['--json', '--require-current-window', '--require-current-window'],
    ]) {
      const { code, out, err, read } = await run(new Map(), args);
      expect(code).toBe(2);
      expect(read).not.toHaveBeenCalled();
      expect(err).toContain('error: fleet resources: --require-current-window may only be specified once');
      if (args.includes('--json')) {
        expect(view(out)).toEqual({ schema: FLEET_RESOURCES_SCHEMA, readOnly: true, error: '--require-current-window may only be specified once' });
      } else {
        expect(out).toBe('');
      }
    }
    const help = await run(new Map(), ['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('--require-current-window');
    expect(help.out).toContain('window applicability only');
    expect(help.read).not.toHaveBeenCalled();
  });

  it('prints a compact satisfied/not-satisfied line with failed lane reasons in text mode', async () => {
    const failed = await run(files(
      { devin: lane(2), codex: lane(2) },
      { devin: { used_frac: 0.5, reset_at: FUTURE }, codex: { used_frac: 0.9, reset_at: PAST } },
    ), ['--require-current-window']);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain(`devin: ok; target=2; used_frac=0.5; reset=${FUTURE}`);
    expect(failed.out).toContain(`codex: ok; target=2; used_frac=0.9; reset=${PAST}`);
    expect(failed.out).toContain(`current-window: not satisfied; evaluated=${NOW.toISOString()}; codex=reset_passed`);
    const ok = await run(files({ devin: lane(2) }, { devin: { used_frac: 0.5, reset_at: FUTURE } }), ['--require-current-window']);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`current-window: satisfied; evaluated=${NOW.toISOString()}`);
  });
});
