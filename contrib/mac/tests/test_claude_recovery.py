"""Offline tick recovery: preserve failed attempts, route once, stop on any result.

RQ-LANERECOVERYQ8: the detector keys on the worker outcome classifier's
EMPTY_ERROR verdict, so every repeated nonzero-exit empty pair reroutes —
the observed claude exit-1 shape and any other crash, kill or timeout — and
each receipt keeps the attempt's own exit code and classified failure label.
"""
import json
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from launch_precheck import claude_recoveries, repair_target
from test_dispatchd import build, tick, queue_job, launch_stubs, held_lanes, lane_slot, dispatched

JOB = 'RQ-CLAUDE-RECOVER'
CHILD = JOB + '-CR1'


def attempt(code, age, reason=None):
    """One measured finish on the claude lane: nonzero exit, empty result."""
    ts = time.strftime('%Y-%m-%dT%H:%M:%S%z', time.localtime(time.time() - age))
    finish = dict(event='finish', job=JOB, lane='claude', empty=True, exit_code=code, ts=ts)
    if reason is not None:
        finish['failure_reason'] = reason
    return [dict(event='launch', job=JOB, repo='phantom', lane='claude', ts=ts), finish]


def attempts(code=1, reason=None):
    """The observed failure shape: two distinct attempts, both empty and nonzero."""
    return attempt(code, 240, reason) + attempt(code, 120, reason)


class ClaudeRecovery(unittest.TestCase):
    def test_detector_takes_repeated_nonzero_empty_finishes_and_keeps_each_classification(self):
        now = time.time()
        # The observed claude failures (exit-1 empties) and every other nonzero
        # code the classifier calls EMPTY_ERROR both count; each receipt carries
        # the attempt's own exit code and the fixed label classify_empty_failure
        # gives it, so a timeout is never collapsed into an agent crash.
        for code, label in ((1, 'agent_exit_nonzero'), (2, 'agent_exit_nonzero'),
                            (124, 'launch_timeout'), (-9, 'agent_exit_nonzero')):
            with self.subTest(code=code):
                rows = attempts(code)
                self.assertEqual(list(claude_recoveries(rows, now)), [JOB])
                for receipt in claude_recoveries(rows, now)[JOB]:
                    self.assertEqual(receipt['exit_code'], code)
                    self.assertEqual(receipt['failure_reason'], label)
        # Mixed codes across the two attempts are still one repeated pattern.
        self.assertEqual(list(claude_recoveries(attempt(1, 240) + attempt(124, 120), now)), [JOB])
        # A recorded diagnostic label is preserved, not re-derived, and capped.
        rows = attempts(2, reason='a-recorded-diagnostic')
        receipts = claude_recoveries(rows, now)[JOB]
        self.assertEqual([r['failure_reason'] for r in receipts], ['a-recorded-diagnostic'] * 2)
        receipts = claude_recoveries(attempts(2, reason='x' * 100), now)[JOB]
        self.assertTrue(all(len(r['failure_reason']) <= 64 for r in receipts))
        # A clean no-op between two failures breaks the streak: no reroute.
        self.assertEqual(list(claude_recoveries(
            attempt(2, 360) + attempt(0, 240) + attempt(2, 120), now)), [])

    def test_classifier_requires_two_distinct_measured_retryable_attempts(self):
        rows = attempts(); now = time.time()
        self.assertEqual(list(claude_recoveries(rows, now)), [JOB])
        self.assertEqual(claude_recoveries(rows[:2] + [rows[1]], now), {})
        self.assertEqual(claude_recoveries(rows[:2] * 2, now), {})
        self.assertEqual(claude_recoveries(rows + [dict(rows[2], ts=rows[3]['ts']), rows[3]], now), {})
        for change in (dict(empty=False), dict(empty=None), dict(exit_code=0), dict(exit_code=True),
                       dict(exit_code=None), dict(pool_error='authentication'), dict(lane='codex-personal'),
                       dict(ts='bad'), dict(ts='2000-01-01T00:00:00Z')):
            with self.subTest(change=change):
                self.assertEqual(claude_recoveries(rows[:-1] + [dict(rows[-1], **change)], now), {})
        for end in (dict(event='claim'), dict(event='publish'), dict(event='outcome', state='MERGED')):
            self.assertEqual(claude_recoveries(rows + [dict(end, job=JOB)], now), {})
        self.assertEqual(repair_target('RQ-FIXUP-phantom-42-abcdef0-CR1', 'phantom').groups(),
                         ('FIXUP', '42', 'abcdef0'))

    def fixture(self, slot=None, needs=None, code=1):
        slots = held_lanes(); slots.update(claude=lane_slot(), **{'codex-personal': slot or lane_slot()})
        tmp = build(slots=slots); self.addCleanup(tmp.cleanup)
        home = Path(tmp.name).resolve(); q = home / '.ashlr-runs/queue'
        queue_job(home, JOB, 'claude')
        prompt = q / f'prompts/{JOB}.md'
        prompt.write_text(f'{JOB} (P1, pool=claude, size<=200): Fix bounded worker retry handling.')
        fields = (q / 'ready.tsv').read_text().strip().split('\t')
        fields.append(json.dumps(dict(needs=needs or [], data_class='internal', max_cost_class='metered')))
        (q / f'run/{JOB}.line').write_text('\t'.join(fields))
        (q / 'ready.tsv').write_text('')
        ledger = home / '.ashlr-runs/metrics/jobs.jsonl'
        ledger.write_text(''.join(json.dumps(r) + '\n' for r in attempts(code)))
        (home / f'.ashlr-runs/{JOB}.log').write_text('original failure evidence\n')
        return home, q, ledger, launch_stubs(home)

    def recovery_rows(self, ledger):
        return [r for r in map(json.loads, ledger.read_text().splitlines())
                if r.get('event') == 'claude_recovery']

    def test_routes_once_and_preserves_evidence_on_success_and_repeated_failure(self):
        for code in (1, 2, 124):
            for empty, exit_code in ((False, 0), (True, 1)):
                with self.subTest(code=code, empty=empty):
                    home, q, ledger, env = self.fixture(code=code)
                    before = ledger.read_text()
                    result = tick(home, env); self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertTrue(dispatched(home, CHILD))
                    self.assertEqual((q / f'run/{CHILD}.line').read_text().split('\t')[2], 'codex-personal')
                    self.assertTrue(ledger.read_text().startswith(before))
                    self.assertEqual((home / f'.ashlr-runs/{JOB}.log').read_text(), 'original failure evidence\n')
                    self.assertIn(CHILD + ' (', (q / f'prompts/{CHILD}.md').read_text())
                    # The reroute record: a truthful fixed reason for the observed
                    # exit-1 pair, the generic nonzero label for any other pair, and
                    # receipts that carry the classifier's own per-attempt labels.
                    row = self.recovery_rows(ledger)[0]
                    expected = 'claude_exit_1_empty_repeated' if code == 1 else 'claude_nonzero_empty_repeated'
                    self.assertEqual(row['reason'], expected)
                    self.assertEqual(row['parent_job'], JOB)
                    self.assertEqual([e['exit_code'] for e in row['evidence']], [code, code])
                    label = 'launch_timeout' if code == 124 else 'agent_exit_nonzero'
                    self.assertEqual([e['failure_reason'] for e in row['evidence']], [label, label])
                    for receipt in row['evidence']:
                        self.assertEqual(set(receipt), {'ts', 'lane', 'exit_code', 'empty', 'repo', 'failure_reason'})
                    # No log or prompt text ever rides along: receipts are fixed
                    # fields, and the original failure evidence is never overwritten.
                    self.assertNotIn('original failure evidence', json.dumps(row))
                    self.assertNotIn('Fix bounded worker retry handling', json.dumps(row))
                    with ledger.open('a') as out:
                        out.write(json.dumps(dict(event='finish', job=CHILD, lane='codex-personal',
                                                  empty=empty, exit_code=exit_code)) + '\n')
                    for _ in range(2):
                        result = tick(home, env); self.assertEqual(result.returncode, 0, result.stderr)
                    rows = list(map(json.loads, ledger.read_text().splitlines()))
                    self.assertEqual(len([r for r in rows if r.get('event') == 'claim' and r.get('job') == CHILD]), 1)
                    self.assertTrue(json.loads((q / 'claude-recoveries.json').read_text())[JOB]['done'])
                    self.assertEqual(len([r for r in rows if r.get('event') == 'claude_recovery']), 1)

    def test_unavailable_or_unauthorized_destinations_defer_until_healthy(self):
        for slot, needs in ((lane_slot(held=True), None), (lane_slot(auth_failed=True), None),
                            (lane_slot(cost_class='metered'), None), (lane_slot(), ['unadvertised'])):
            with self.subTest(slot=slot, needs=needs):
                home, q, ledger, env = self.fixture(slot, needs)
                result = tick(home, env); self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse(dispatched(home, CHILD))
                self.assertIn(CHILD, (q / 'ready.tsv').read_text())
                if needs is None:
                    slots = json.loads((q / 'slots.json').read_text())
                    slots['codex-personal'] = lane_slot()
                    (q / 'slots.json').write_text(json.dumps(slots))
                    (q / f'prompts/{CHILD}.md').unlink()  # interrupted prompt preparation repairs itself
                    result = tick(home, env); self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertTrue(dispatched(home, CHILD))


if __name__ == '__main__': unittest.main()
