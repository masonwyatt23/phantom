"""FIXUP-CI repair policy tests for contrib/mac/main-guardian.py (RQ-GUARDIANRECOVERYQ8).

The guardian mirror is loaded from contrib/mac and aimed at a temporary HOME;
the real ~/.ashlr-runs is never read or written. Every fleet action (gh, git)
is served from in-memory fixtures through the module's run(), so the suite
makes no network or host calls and never runs the guardian main entry point.
It locks the reviewed repair policy: one active repair per failing workflow,
frontier escalation after a failed repair, an operator hold after two, and
full state clearing when a failure resolves.

Queue semantics under test: ready.tsv holds only jobs still waiting to launch,
dispatchd removes the row when it writes run/<jid>.fin, so a finished repair
is tracked through the per-workflow identity state (ci_fixes), not the queue.
"""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / 'contrib' / 'mac' / 'main-guardian.py'
SPEC = importlib.util.spec_from_file_location('guardian_under_test', SOURCE)
g = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(g)

REPO = 'phantom'
BRANCH = 'main'
URL = 'https://github.com/ashlrai/phantom/pull/733'
WF = 'Nightly Coverage'
BASE101 = 'FIXUP-CI-phantom-nightly-coverage-101'
BASE102 = 'FIXUP-CI-phantom-nightly-coverage-102'


def ztime(delta=0):
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() + delta))


class GuardianCiTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='guardian-ci-test-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for k, suffix in [('R', 'runs'), ('Q', 'runs/queue'), ('G', 'runs/guardian'), ('P', 'repos'), ('WT', 'repos/wt')]:
            setattr(g, k, str(self.root / suffix)); Path(getattr(g, k)).mkdir(parents=True, exist_ok=True)
        for suffix in ('run', 'prompts'):
            (Path(g.Q) / suffix).mkdir()
        (Path(g.Q) / 'ready.tsv').write_text('')
        g.LOG = str(self.root / 'log'); g.INC = str(self.root / 'incidents'); g.STATUS = str(self.root / 'status')
        g.DRY = False; g.FORCE = False
        self.runs_by_repo = {}
        self.prs = {}
        self.run_list_failed = False
        self.log_failed = 0

        def fake_run(cmd, cwd=None, timeout=600):
            if self.run_list_failed and 'list' in cmd[:3]:
                return 1, 'gh unavailable'
            if cmd[:2] == ['gh', 'run']:
                if 'list' in cmd:
                    repo = cmd[cmd.index('-R') + 1].rsplit('/', 1)[1]
                    return 0, json.dumps(self.runs_by_repo.get(repo, []))
                self.log_failed += 1
                return 0, 'failed log tail'
            if cmd[:2] == ['gh', 'pr']:
                return self.prs.get(cmd[3], (1, 'no such PR'))  # gh pr view <url> -R ...
            raise AssertionError('unexpected command ' + ' '.join(cmd))

        p = patch.object(g, 'run', fake_run); p.start(); self.addCleanup(p.stop)
        p = patch.object(g.sp, 'run', side_effect=AssertionError('Unexpected subprocess'))
        p.start(); self.addCleanup(p.stop)
        self.S = {repo: {'branch': BRANCH} for repo in g.REPOS}

    # ---- fixtures -------------------------------------------------------------

    def red_run(self, rid=101, name=WF, conclusion='failure', delta=-60):
        r = {'databaseId': rid, 'workflowName': name, 'conclusion': conclusion,
             'createdAt': ztime(delta), 'headSha': 'a' * 40, 'event': 'schedule'}
        self.runs_by_repo.setdefault(REPO, []).insert(0, r)  # gh lists newest first
        return r

    def scan(self):
        self.S['_ci_ts'] = 0
        g.ci_scan(self.S)
        return self.S

    def queued(self):
        return [l.split('\t')[0] for l in (Path(g.Q) / 'ready.tsv').read_text().splitlines()]

    def tier_of(self, jid):
        for l in (Path(g.Q) / 'ready.tsv').read_text().splitlines():
            if l.split('\t')[0] == jid:
                return l.split('\t')[3]
        return None

    def ident(self, name=WF):
        return self.S[REPO]['ci_fixes'].get(name)

    def incidents(self):
        try:
            return Path(g.INC).read_text()
        except FileNotFoundError:
            return ''

    def launch(self, jid, done=True, publish=None, stale_publication=False):
        """Mark a job dispatched and (optionally) finished, like dispatchd does."""
        rows = [l for l in (Path(g.Q) / 'ready.tsv').read_text().splitlines() if l.split('\t')[0] != jid]
        (Path(g.Q) / 'ready.tsv').write_text('\n'.join(rows) + ('\n' if rows else ''))
        (Path(g.Q) / 'run' / (jid + '.line')).write_text(jid + '\tphantom\tclaude\twork\tfixture\n')
        if done:
            fin = Path(g.Q) / 'run' / (jid + '.fin')
            fin.write_text(str(int(time.time() - 120)))
            os.utime(fin, ns=(int((time.time() - 120) * 1e9),) * 2)
            if publish is not None:
                pub = Path(g.R) / (jid + '.publish')
                pub.write_text(publish + '\n')
                when = time.time() - (4000 if stale_publication else 60)
                os.utime(pub, ns=(int(when * 1e9),) * 2)
        return jid

    def aged_finish(self, jid, hours):
        fin = Path(g.Q) / 'run' / (jid + '.fin')
        os.utime(fin, ns=(int((time.time() - hours * 3600) * 1e9),) * 2)

    def pool_error(self, jid):
        m = Path(g.R) / 'metrics'
        m.mkdir(exist_ok=True)
        with open(m / 'jobs.jsonl', 'a') as f:
            f.write(json.dumps({'job': jid, 'event': 'finish', 'pool_error': True}) + '\n')

    def pr(self, jid, url=URL, state='OPEN'):
        ts = ztime(-60)
        self.prs[url] = (0, json.dumps({'url': url, 'state': state, 'baseRefName': BRANCH,
                                       'headRefName': 'codex-bridge/' + jid,
                                       'mergedAt': ts if state == 'MERGED' else None,
                                       'closedAt': ts if state == 'CLOSED' else None}))

    # ---- one active repair per failure identity --------------------------------

    def test_repeated_failures_share_one_active_repair(self):
        self.red_run(101)
        self.scan()
        self.assertEqual(self.queued(), [BASE101])
        self.assertEqual(self.ident()['attempts'], 1)
        fetches = self.log_failed
        self.red_run(102)  # the workflow fails again while the first repair is still queued
        self.scan()
        self.assertEqual(self.queued(), [BASE101])  # one active repair, not one per run
        self.assertEqual(self.ident()['jobs'], [BASE101])
        self.assertEqual(self.ident()['wait'], 'queued or running')
        self.assertEqual(self.log_failed, fetches)  # no needless log fetch for a deduped rerun

    def test_open_pr_keeps_single_repair(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101, publish='RESULT PR ' + URL + ' SENS=[]')
        self.pr(BASE101)
        self.red_run(102)
        self.scan()
        self.assertEqual(self.queued(), [])  # the open PR is the active repair: no duplicate job
        self.assertEqual(self.ident()['jobs'], [BASE101])
        self.assertEqual(self.ident()['wait'], 'PR open; awaiting merge')
        self.assertEqual(self.ident()['attempts'], 1)

    def test_finished_unpublished_waits(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101)  # finished, no publication evidence yet
        self.red_run(102)
        self.scan()
        self.assertEqual(self.queued(), [])
        self.assertEqual(self.ident()['jobs'], [BASE101])
        self.assertEqual(self.ident()['wait'], 'finished; awaiting publication')

    def test_uncertain_publication_never_duplicates(self):
        self.red_run(101)
        self.scan()
        for result in ('RESULT HOLD operator', 'RESULT ABORT push', '', 'RESULT PR https://github.com/other/repo/pull/1'):
            with self.subTest(result=result):
                self.launch(BASE101, publish=result)
                self.scan()
                self.assertEqual(self.queued(), [])  # uncertainty keeps the repair active
                self.assertEqual(self.ident()['jobs'], [BASE101])

    def test_separate_workflows_get_separate_repairs(self):
        self.red_run(101, name=WF)
        self.red_run(201, name='Nightly Lint')
        self.scan()
        self.assertEqual(len(self.queued()), 2)
        self.assertEqual(self.ident(WF)['attempts'], 1)
        self.assertEqual(self.ident('Nightly Lint')['attempts'], 1)

    # ---- failed repairs escalate ----------------------------------------------

    def test_failed_repair_escalates_to_frontier(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101, publish='RESULT EMPTY (dispatchd: no changes, publish skipped)')
        self.red_run(102)
        self.scan()
        self.assertEqual(self.queued(), [BASE102 + '-r2'])
        self.assertEqual(self.tier_of(BASE102 + '-r2'), 'frontier')
        self.assertEqual(self.ident()['jobs'], [BASE101, BASE102 + '-r2'])
        self.assertEqual(self.ident()['attempts'], 2)
        self.assertIn('escalated to frontier', self.incidents())

    def test_two_failed_repairs_hold_for_review(self):
        self.red_run(101)
        self.scan()
        jid2 = BASE102 + '-r2'
        self.red_run(102)
        self.launch(BASE101, publish='RESULT EMPTY')
        self.scan()
        self.launch(jid2, publish='RESULT EMPTY')
        self.red_run(103)
        self.scan()
        self.scan()  # a second sweep must not repeat the hold or add a third job
        self.assertEqual(self.queued(), [])
        self.assertEqual(self.ident()['jobs'], [BASE101, jid2])
        self.assertTrue(self.ident()['review'])
        self.assertIn('review needed', self.ident()['wait'])
        self.assertEqual(self.incidents().count('holding for operator review'), 1)

    def test_closed_pr_counts_as_failed_and_escalates(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101, publish='RESULT PR ' + URL + ' SENS=[]')
        self.pr(BASE101, state='CLOSED')
        self.red_run(102)
        self.scan()
        self.assertEqual(self.queued(), [BASE102 + '-r2'])
        self.assertEqual(self.ident()['jobs'], [BASE101, BASE102 + '-r2'])
        self.assertIn('PR closed without merging', self.incidents())

    def test_merged_fix_then_still_red_escalates(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101, publish='RESULT PR ' + URL + ' SENS=[]')
        self.pr(BASE101, state='MERGED')
        self.red_run(102)
        self.scan()
        self.assertEqual(self.queued(), [BASE102 + '-r2'])
        self.assertEqual(self.ident()['jobs'], [BASE101, BASE102 + '-r2'])
        self.assertEqual(self.ident()['attempts'], 2)
        self.assertIn('fix landed but the failure persisted', self.incidents())
        self.assertEqual(self.ident()['phases'][BASE101], ('landed', 'merged'))  # settled PR evidence is cached

    def test_stale_publication_is_not_a_failure(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101, publish='RESULT EMPTY', stale_publication=True)  # predates the finish marker
        self.red_run(102)
        self.scan()
        self.assertEqual(self.queued(), [])
        self.assertEqual(self.ident()['jobs'], [BASE101])
        self.assertEqual(self.ident()['wait'], 'publication belongs to an older launch')

    def test_pr_evidence_unavailable_stays_active(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101, publish='RESULT PR ' + URL + ' SENS=[]')
        self.prs[URL] = (1, 'gh down')
        self.red_run(102)
        self.scan()
        self.assertEqual(self.queued(), [])
        self.assertEqual(self.ident()['jobs'], [BASE101])
        self.assertEqual(self.ident()['wait'], 'PR status unavailable')

    def test_pool_lost_retries_the_same_slot(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101)
        self.pool_error(BASE101)
        self.scan()
        self.assertEqual(self.queued(), [BASE101 + '-r'])
        self.assertEqual(self.tier_of(BASE101 + '-r'), 'work')
        self.assertEqual(self.ident()['jobs'], [BASE101, BASE101 + '-r'])
        self.assertEqual(self.ident()['attempts'], 1)  # a usage limit did not consume the attempt

    def test_pool_chain_is_bounded_and_ends_in_review(self):
        self.red_run(101)
        self.scan()
        for jid in (BASE101, BASE101 + '-r', BASE101 + '-r2', BASE101 + '-r2-r'):
            self.launch(jid)
            self.pool_error(jid)
            self.scan()
        # work attempt, its pool retry, frontier attempt, its pool retry: then a hold, never a third attempt
        self.assertEqual(self.queued(), [])
        self.assertEqual(self.ident()['jobs'], [BASE101, BASE101 + '-r', BASE101 + '-r2', BASE101 + '-r2-r'])
        self.assertEqual(self.ident()['attempts'], 2)
        self.assertTrue(self.ident()['review'])
        self.assertIn('holding for operator review', self.incidents())

    def test_no_publication_long_after_finish_fails(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101)
        self.aged_finish(BASE101, hours=7)  # dispatcher never published anything
        self.red_run(102)
        self.scan()
        self.assertEqual(self.queued(), [BASE102 + '-r2'])
        self.assertEqual(self.ident()['jobs'], [BASE101, BASE102 + '-r2'])
        self.assertIn('no publication long after finish', self.incidents())

    def test_adopts_orphan_repair_from_previous_guardian(self):
        self.red_run(101)
        self.launch(BASE101, publish='RESULT PR ' + URL + ' SENS=[]')  # pre-change guardian admitted it
        self.pr(BASE101)
        self.scan()
        self.assertEqual(self.queued(), [])  # adopted as active, not duplicated
        self.assertEqual(self.ident()['jobs'], [BASE101])
        self.assertEqual(self.ident()['attempts'], 1)
        self.assertEqual(self.ident()['wait'], 'PR open; awaiting merge')

    def test_state_round_trip_keeps_dedup_and_cache(self):
        self.red_run(101)
        self.scan()
        self.launch(BASE101, publish='RESULT PR ' + URL + ' SENS=[]')
        self.pr(BASE101, state='MERGED')
        self.red_run(102)
        self.scan()
        g.save_state(self.S)  # the real state file, reloaded like the next sweep does
        reloaded = g.load_state()
        self.assertEqual(reloaded[REPO]['ci_fixes'][WF]['jobs'], [BASE101, BASE102 + '-r2'])
        reloaded['_ci_ts'] = 0
        g.ci_scan(reloaded)
        self.assertEqual(self.queued(), [BASE102 + '-r2'])  # no duplicate after reload
        self.assertEqual(reloaded[REPO]['ci_fixes'][WF]['phases'][BASE101], ['landed', 'merged'])  # cache survives as JSON

    # ---- resolved failures clear their state ----------------------------------

    def test_resolved_failure_clears_its_state(self):
        self.red_run(101)
        self.scan()
        self.red_run(102)
        self.launch(BASE101, publish='RESULT EMPTY')
        self.scan()
        self.assertEqual(self.ident()['attempts'], 2)
        self.red_run(202, conclusion='success')
        self.scan()
        self.assertEqual(self.S[REPO]['ci_fixes'], {})
        self.assertEqual(self.S[REPO]['ci_red'], [])
        self.assertIn('RESOLVED CI', self.incidents())

    def test_unreadable_run_list_keeps_state(self):
        self.red_run(101)
        self.scan()
        self.run_list_failed = True
        self.scan()
        self.assertEqual(self.ident()['jobs'], [BASE101])  # no evidence of green: nothing is cleared
        self.assertEqual(self.queued(), [BASE101])
        self.assertNotIn('RESOLVED CI', self.incidents())

    def test_green_repo_has_no_ci_state(self):
        self.red_run(101, conclusion='success')
        self.scan()
        self.assertEqual(self.S[REPO]['ci_fixes'], {})
        self.assertNotIn('RESOLVED CI', self.incidents())

    # ---- human surface ---------------------------------------------------------

    def test_status_table_shows_the_repair_wait(self):
        self.S[REPO].update(ci_red=[WF + '#101'],
                            ci_fixes={WF: {'jobs': [], 'attempts': 2, 'wait': 'PR open; awaiting merge',
                                           'review': False, 'phases': {}}})
        g.write_status(self.S)
        text = Path(g.STATUS).read_text()
        self.assertIn(WF + '#101 (PR open; awaiting merge)', text)


if __name__ == '__main__':
    unittest.main()
