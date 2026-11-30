# Main Guardian

The main guardian keeps every repo's default branch green after merge.

## How it works

When a PR lands on main, the guardian enqueues a `FIXUP-MAIN` job. A loop
runs detached post-merge verification (CI checks) against that merge commit
and writes pass / fail / unknown results to a state file. Each state entry
is keyed so the next loop iteration skips already-verified work.

## CLI commands

Run `phm fleet status` for guardian freshness, launch service state, last exit
code and recent log error counts together. `phm fleet status --json` and
`phm fleet status-api --json` expose the same typed `guardian` evidence
(`age`, `service`, `log`, `level`, `reason`, `nextStep`). Stale or unavailable
evidence includes one next step; missing evidence stays unknown. This only
reads status, launchd and a bounded log tail; it never starts guardian jobs.

| Command | Role |
|---------|------|
| `ashlr fleet guardian-verify` | Runs verification passes until all manifest entries are pass or fail |
| `ashlr fleet guardian-compact` | Prunes stale entries so the state file reflects only active manifests |
| `ashlr fleet guardian-retry` | Removes a failed entry so it can be re-verified |
| `ashlr fleet main-repair-time` | Measures how long each `FIXUP-MAIN` repair takes |
| `ashlr fleet stuck-fixes` | Lists `FIXUP-MAIN` jobs whose PR is still open past 20 minutes |
| `ashlr fleet guardian-stuck` | Reports repos red for over 60 minutes with no current job; use `--json` for the typed report |
| `ashlr fleet main-red-age` | Reports each repo's guardian state and minutes red from `~/.ashlr-runs/guardian/state.json` (read-only; `--state <file>` overrides) |

Exit codes: `0` pass, `1` fail, `2` invalid args, `3` unknown/cancelled,
`4` timeout, `5` another guardian already holds the state file (retry later).

## Repair escalation

For a read-only service and freshness check, run `phm fleet health-age --service`
on the guardian's macOS user session. Add `--json` for the typed report. Exit 0
requires a fresh status, a loaded service and a successful last exit; exit 1
includes stale or missing status, an unloaded service, a failed exit, or unknown
evidence. A loaded service without a recorded exit is unknown, not a success.
The check reads launchd without changing it or printing its raw output. Follow
the diagnostic in the report to inspect the service or its logs. Add `--diagnose` to run the status, service and log checks together and list
one repair per problem; it only reads, so it never repeats the guardian's own
fixups. The existing `phm fleet health-age` checks freshness alone. Add `--log` to count error,
failed, failure and exception lines in the last 24 hours of the bounded 256 KiB
log tail. The JSON `log` object reports source availability, recent errors and
error lines with missing, invalid or future timestamps separately; it never
prints log text. Missing logs or undated errors are unknown and exit 1. The
count is limited to the tail, not necessarily the entire 24-hour period.

1. **Compact** prunes old entries. Stale state (entries no longer in the
   manifest) is removed so the state file stays under 1 000 entries.
2. **Retry** drops a specific failed entry. The output state is then fed
   back into `guardian-verify`, which re-runs verification for that repo.
3. **Repair time** is tracked via `~/.ashlr/guardian.jsonl` and
   `~/.ashlr/jobs-finished.jsonl` so slow repairs surface in `main-health`.

## Nightly CI repairs (FIXUP-CI)

Every ~25 minutes the guardian also scans the latest Actions run of each
workflow on each default branch. A failed run queues one `FIXUP-CI` repair.

**One active repair per failure.** The failure's identity is the repo plus the
workflow name. While a repair for that identity is queued, running, awaiting
publication, or has an open fix PR, every later failed run reuses it: the
guardian never queues a second repair for the same failure. Unreadable or
incomplete evidence (a held publication, an unavailable PR status) keeps the
repair active rather than guessing, so uncertainty cannot create a duplicate.

**Failed repairs escalate.** Only proof of failure counts: a published EMPTY
result, a PR closed without merging, or a finish with no publication long past.
The first repair runs at `work` tier. When it fails, the next repair is
admitted at `frontier` tier. After two failed repairs the failure holds for
review instead of a third identical job: an incident is written once, the
status table shows the hold, and an operator (or an agent acting for one)
decides whether to retry, re-diagnose, or accept it. A job killed by a usage
limit before doing any work keeps its retry slot: it re-runs at the same tier
without consuming an attempt, and a bounded retry chain escalates rather than
looping forever.

**Resolved failures clear their state.** When the workflow's latest run is
green again, the failure's repair state (attempts, job list, holds, cached PR
evidence) is deleted from `guardian/state.json` and a `RESOLVED CI` incident
is recorded. A scan that cannot read the run list clears nothing: only
positive evidence of green resolves a failure.

The per-repo state lives in `ci_fixes` inside `guardian/state.json`, keyed by
workflow name (`jobs`, `attempts`, `wait`, `review`, `phases`), and
`ashlr fleet main-health --json` keeps reporting the `ci_red` list. In the
status table each red workflow carries its repair's current wait, for example
`Nightly Coverage#1234 (PR open; awaiting merge)`.

The guardian script is mirrored in the repo at `contrib/mac/main-guardian.py`
(manifest class `manual`, pinned to the live digest recorded 2026-11-06). The
live `~/.ashlr-runs/bin/main-guardian.py` is unchanged by this mirror: adoption
is a separate reviewed operator step, and `python3 fleet/sync.py --json`
reports the drift (the mirror minus the live file) plus a `pin-mismatch` if
the live file has moved since the pin. The staged publication-aware and
durability candidates from 2026-11-06 remain separate follow-ons that must be
rebased onto this mirror before any adoption.

## Revert behavior

Guardian failures do not auto-revert. A `fail` result records the reason
(`code-failure`, `verification-infrastructure`, `invalid-input`, etc.) and
the failure category (`code`, `infra`, `timeout`). An agent watches the
fleet lanes; red repos with no fix jobs surface through `main-health-needs-you`
as urgent items so a human or agent can act (manual revert, infra fix, or
retry).

## ashlr fleet main-health

`ashlr` exposes a `/api/verse/runs-history/main-health` endpoint that reports:

- Per-repo state: green, red, or unknown (with failing check and SHA).
- `stale` flag: the guardian has not written status recently.
- `guardianOff` flag: the kill-switch (`~/.ashlr-runs/queue/MAIN_GUARDIAN_OFF`)
  is active, pausing all guardian work.

Run the typed CLI to inspect:

```
ashlr fleet main-repair-time --json
```

Agents read this data to decide whether to enqueue a retry, investigate a
code failure, or flag infrastructure for a fleet member.

`main-health` reconciles listed repair jobs with the bounded tail of the
dispatcher ledger. A recorded launch followed by an empty finish no longer
counts as an active repair, even if the worker exited successfully. If the
branch is still red, the existing urgent “red with no fix job” alert applies.
A newer attempt, a published PR, or uncertain evidence retains the assignment;
only the guardian's observed CI state establishes recovery. This is read-only:
it does not retry jobs, bypass the kill switch, or change dispatch policy.

Each red repo in `ashlr fleet main-health --json` also carries `emptyAttempts`
(empty fix attempts for that failure since its last published fix or non-empty
finish; duplicate ledger rows count once) and `retryHold`. At two empty
attempts with no other active repair, `retryHold` is `true`: do not enqueue
the same fix again. Needs-you then says the branch is red after N empty
attempts and to fix or revert by hand. Counts are per repo, so one repo's
empty attempts never hold another's. `bin/main-guardian.py` is unchanged;
dispatchers read `retryHold` instead of guessing.

`guardian-stuck` reads `guardian/state.json` under `ASHLR_RUNS_DIR` (or
`~/.ashlr-runs` by default). It exits 1 for stuck entries or unread/invalid
state, 0 when none are found, and 2 for invalid arguments. Revert status is
unknown unless the state records `revert_status` or a boolean `reverted`.
