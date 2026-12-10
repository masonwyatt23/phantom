import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ScorecardSnapshotIfDueResult } from '../src/core/fleet/scorecard.js';
import {
  appendScorecardSnapshotPass,
  appendScorecardSnapshotPassError,
  scorecardSnapshotPassJournalPath,
  SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/scorecard-snapshot-pass-journal.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-scorecard-snapshot-journal-'));
  journalPath = join(dir, 'metrics', 'improve-scorecard-snapshot.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<ScorecardSnapshotIfDueResult> = {}): ScorecardSnapshotIfDueResult {
  return {
    wrote: true,
    state: 'wrote',
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendScorecardSnapshotPass', () => {
  it('journals a healthy wrote pass as an ok heartbeat row with tallies', async () => {
    appendScorecardSnapshotPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=wrote');
    expect(row!['detail']).toContain('wrote=true');
  });

  it('journals designed-absence states as ok heartbeat rows with no signals', async () => {
    for (const state of ['fresh', 'unsupported'] as const) {
      await rm(journalPath, { force: true });
      appendScorecardSnapshotPass(pass({ wrote: false, state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'ok', signals: [] });
      expect(row!['detail']).toContain(`state=${state}`);
      expect(row!['detail']).toContain('wrote=false');
    }
  });

  it('signals a refused window append and names the failed windows in detail', async () => {
    appendScorecardSnapshotPass(pass({
      wrote: false,
      state: 'append-failed',
      failedWindows: ['7d', '30d'],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['append-failed'] });
    expect(row!['detail']).toContain('state=append-failed');
    expect(row!['detail']).toContain('failed=7d+30d');
  });

  it('signals each degraded freshness-read reason the result carried', async () => {
    for (const reason of ['file-limit', 'byte-limit', 'row-limit', 'io-error'] as const) {
      await rm(journalPath, { force: true });
      appendScorecardSnapshotPass(pass({
        historyStopReasons: [reason],
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-history-${reason}`]);
      expect(row!['detail']).toContain(`history=${reason}`);
    }
  });

  it('keeps append-failed and freshness signals together on one pass', async () => {
    appendScorecardSnapshotPass(pass({
      wrote: false,
      state: 'append-failed',
      failedWindows: ['30d'],
      historyStopReasons: ['io-error'],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['append-failed', 'src-history-io-error']);
  });

  it('never signals unsupported-platform — the win32 custody boundary is a designed absence', async () => {
    appendScorecardSnapshotPass(pass({
      wrote: false,
      state: 'fresh',
      historyStopReasons: ['unsupported-platform'],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('history=unsupported-platform');
  });

  it('ignores reason strings outside the degraded vocabulary', async () => {
    appendScorecardSnapshotPass(pass({
      historyStopReasons: ['bogus-reason'] as unknown as ScorecardSnapshotIfDueResult['historyStopReasons'],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
  });

  it('journals a reported error as an error row without invented tallies', async () => {
    appendScorecardSnapshotPass(pass({ wrote: false, state: 'error' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('state=error');
    expect(row!['detail']).toContain('wrote=false');
  });

  it('appends one row per pass in order', async () => {
    appendScorecardSnapshotPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    appendScorecardSnapshotPass(pass({ wrote: false, state: 'fresh' }), { journalPath, now: new Date('2026-12-01T12:00:00.000Z') });
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ state: 'ok' });
    expect(all[1]).toMatchObject({ state: 'ok' });
    expect(all[1]!['at']).toBe('2026-12-01T12:00:00.000Z');
  });
});

describe('appendScorecardSnapshotPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendScorecardSnapshotPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });

  it('scrubs the error detail', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendScorecardSnapshotPassError(`saw ${token}`, { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('scorecardSnapshotPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(scorecardSnapshotPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE));
  });
});
