#!/usr/bin/env python3
"""Main guardian (Mason t1270u, Nov 1 2026). Keeps every ashlrai default branch green while PRs merge without per-PR CI.
Each run: for each repo, ls-remote the default branch (cheap). If the SHA changed since the last check, update a dedicated
detached worktree and run the repo's quick checks (ashlr.verify.json 'quick' profile, else a fallback). Red -> rerun once
(pass on rerun = flaky -> FIXUP-FLAKY job); still red -> FIXUP-MAIN job at critical priority into the shared pool
(ready.tsv, router.py picks the resource). Same breakage key = one job. Two failed fixes -> frontier tier retry; then a
revert PR of the breaking range through the normal PR + merge queue (gh pr merge --auto, never force-push to default).
Every ~25 min also scans failed default-branch Actions runs (nightly CI) and queues FIXUP-CI jobs, deduplicated by
failure identity (repo + workflow): one active repair per failing workflow, a failed repair escalates to the frontier
tier, two failed repairs hold for review, and a green run clears the failure's repair state.
Kill switch: queue/MAIN_GUARDIAN_OFF. Skips while ~/.ashlr-runs/PAUSE (memguard) exists or free RAM < 8 GB.
No secrets read or printed. Flags: --force (ignore SHA cache), --dry (no enqueue/PR), --repo NAME."""
import json, os, re, subprocess as sp, sys, time, fcntl
H = os.path.expanduser("~"); R = H + "/.ashlr-runs"; Q = R + "/queue"; G = R + "/guardian"; P = H + "/Projects/ashlrai"
WT = P + "/wt"; STATUS = R + "/supervisor/status-main-guardian.md"; INC = R + "/leader/INCIDENTS.md"; LOG = G + "/guardian.log"
os.environ["PATH"] = ":".join([H + "/.local/bin", H + "/.bun/bin", H + "/.cargo/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])
os.environ.setdefault("CI", "1"); os.environ["GIT_TERMINAL_PROMPT"] = "0"
ARGS = sys.argv[1:]; FORCE = "--force" in ARGS; DRY = "--dry" in ARGS
ONLY = ARGS[ARGS.index("--repo") + 1] if "--repo" in ARGS else None
# repo -> fallback quick checks when no ashlr.verify.json quick profile exists
FALLBACK = {"lexicon": [["npm", "run", "typecheck"]], "ashlr-stack": [["bun", "run", "typecheck"]],
            "ashlar-landing": [["npm", "run", "build"]], "measurably": [["npm", "run", "typecheck"]]}
REPOS = ["phantom", "phantom-secrets", "ashlr-md", "ashlr-plugin", "locus", "lexicon", "ashlr-stack", "ashlar-landing", "measurably"]
CI_EVERY = 25 * 60

def now(): return time.strftime("%Y-%m-%d %H:%M:%S")
def log(m):
    with open(LOG, "a") as f: f.write(f"{now()} {m}\n")
def run(cmd, cwd=None, timeout=600):
    try:
        p = sp.run(cmd, cwd=cwd, stdout=sp.PIPE, stderr=sp.STDOUT, text=True, timeout=timeout)
        return p.returncode, p.stdout[-6000:]
    except sp.TimeoutExpired as e: return 124, f"TIMEOUT after {timeout}s"
    except FileNotFoundError as e: return 127, str(e)
def git(*a, cwd=None, timeout=300): return run(["git", *a], cwd=cwd, timeout=timeout)
def scrub(t):
    return re.sub(r"(gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[a-z]-[A-Za-z0-9-]+|(?i:(token|secret|password|key)\s*[=:]\s*)\S+)", "[REDACTED]", t)
def load_state():
    try: return json.load(open(G + "/state.json"))
    except Exception: return {}
def save_state(s):
    json.dump(s, open(G + "/state.json.tmp", "w"), indent=1); os.replace(G + "/state.json.tmp", G + "/state.json")
def free_ram_gb():
    _, o = run(["vm_stat"], timeout=10); ps = 16384; s = 0
    for l in o.splitlines():
        if "page size of" in l: ps = int(re.findall(r"\d+", l)[0])
        if re.match(r"Pages (free|inactive|speculative)", l): s += int(re.findall(r"\d+", l)[0])
    return s * ps / 2**30
def default_branch(repo):
    rc, o = git("symbolic-ref", "--short", "refs/remotes/origin/HEAD", cwd=f"{P}/{repo}")
    return o.strip().split("/", 1)[1] if rc == 0 else "main"

def in_queue(jid):
    try:
        if any(l.split("\t")[0] == jid for l in open(Q + "/ready.tsv")): return True
    except Exception: pass
    return os.path.exists(f"{Q}/run/{jid}.line") and not os.path.exists(f"{Q}/run/{jid}.fin")
def job_done(jid): return os.path.exists(f"{Q}/run/{jid}.fin")
FIX_STALE_S = 45 * 60  # red this long with the first fix still open: run a frontier fix alongside it
def red_age(st):
    try: return time.time() - time.mktime(time.strptime(st["red_since"], "%Y-%m-%d %H:%M:%S"))
    except Exception: return 0
def pool_lost(jid):
    """True when the job's newest finish row carries a pool error (usage limit): it did no work, so its red still has no fix."""
    try:
        with open(R + "/metrics/jobs.jsonl", "rb") as f:
            f.seek(0, 2); f.seek(max(f.tell() - 3000000, 0)); rows = f.read().decode("utf8", "replace").splitlines()
    except Exception: return False
    for l in reversed(rows):
        if f'"{jid}"' in l and '"finish"' in l:
            try: return bool(json.loads(l).get("pool_error"))
            except Exception: return False
    return False
PUBLISHABLE = {"phantom", "phantom-secrets", "ashlr-plugin", "locus", "lexicon", "ashlr-md", "ashlr-stack"}  # publish.sh allow list: other repos get checks only, a job there can never open a PR
def enqueue(jid, repo, tier, prompt):
    if in_queue(jid): return False
    if repo not in PUBLISHABLE: log(f"skip {jid}: {repo} not on the publish allow list"); return False
    if DRY: log(f"DRY enqueue {jid}"); return True
    pf = f"{Q}/prompts/{jid}.md"; open(pf, "w").write(prompt)
    with open(Q + "/ready.lock", "a") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        lines = open(Q + "/ready.tsv").read().splitlines() if os.path.exists(Q + "/ready.tsv") else []
        rows = [l for l in lines if l.split("\t")[0] != jid]
        # critical jobs go to the front so the router launches them first
        # dispatchd interleaves lanes and starts with codex-cmp, so a FIXUP-MAIN on the claude lane waited behind every newer job (r2 sat 55 min); the router re-picks at launch
        rows.insert(0, "\t".join([jid, repo, "codex-cmp" if jid.startswith("FIXUP-MAIN") else "claude", tier, pf]))
        open(Q + "/ready.tsv.tmp-g", "w").write("\n".join(rows) + "\n"); os.replace(Q + "/ready.tsv.tmp-g", Q + "/ready.tsv")
    with open(Q + "/dispatch-events.log", "a") as f: f.write(f"{now()} GUARDIAN enqueued {jid} {repo} tier={tier}\n")
    log(f"enqueued {jid} {repo} {tier}"); return True
def refront():
    """Keep waiting FIXUP-MAIN lines first: a tick rewrites ready.tsv in round order, and a router miss puts them back in line. Uses ready.lock, which dispatchd holds for its whole tick."""
    if DRY: return
    with open(Q + "/ready.lock", "a") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        lines = open(Q + "/ready.tsv").read().splitlines()
        top = [l.split("\t") for l in lines if l.startswith("FIXUP-MAIN-")]
        if not top: return
        rows = ["\t".join(f[:2] + ["codex-cmp"] + f[3:]) for f in top] + [l for l in lines if not l.startswith("FIXUP-MAIN-")]
        open(Q + "/ready.tsv.tmp-g", "w").write("\n".join(rows) + "\n"); os.replace(Q + "/ready.tsv.tmp-g", Q + "/ready.tsv")
def incident(m):
    with open(INC, "a") as f: f.write(f"{now()} INCIDENT main-guardian: {m}\n")

def checks_for(repo, wt):
    try:
        cfg = json.load(open(wt + "/ashlr.verify.json"))
        cs = [(c["cmd"], c.get("cwd", "."), max(int(c.get("timeoutMs", 300000)) // 1000, 120)) for c in cfg.get("commands", [])
              if "quick" in c.get("profiles", []) and c.get("required", True)]
        if cs: return cs
    except Exception: pass
    return [(c, ".", 600) for c in FALLBACK.get(repo, [])]
def deps(repo, wt, st):
    """Install deps only when the lockfile changed (cache key in state)."""
    for lock, cmd in (("bun.lock", ["bun", "install", "--frozen-lockfile"]), ("bun.lockb", ["bun", "install", "--frozen-lockfile"]),
                      ("package-lock.json", ["npm", "ci", "--no-audit", "--no-fund", "--ignore-scripts"]), ("pnpm-lock.yaml", ["pnpm", "install", "--frozen-lockfile"])):
        if os.path.exists(f"{wt}/{lock}"):
            _, h = run(["shasum", "-a", "256", f"{wt}/{lock}"]); h = h[:64]
            if st.get("lock") == h and os.path.isdir(wt + "/node_modules"): return 0, ""
            rc, o = run(cmd, cwd=wt, timeout=900)
            if rc == 0: st["lock"] = h
            return rc, o
    return 0, ""
def verify(repo, wt, st):
    rc, o = deps(repo, wt, st)
    if rc: return False, "deps", o
    env_target = {"CARGO_TARGET_DIR": f"{G}/target-{repo}"}
    os.environ.update(env_target)
    cs = checks_for(repo, wt)
    if not cs: return True, "none", "no quick checks defined"
    for cmd, cwd, to in cs:
        rc, o = run(["nice", "-n", "10", *cmd], cwd=os.path.join(wt, cwd), timeout=to * 2)
        if rc: return False, " ".join(cmd), o
    return True, "ok", ""

def fix_prompt(jid, repo, branch, lo, hi, what, out, tier, kind):
    rng = f"{lo[:10]}..{hi[:10]}" if lo else hi[:10]
    _, commits = git("log", "--oneline", "-n", "30", f"{lo}..{hi}" if lo else f"-1", hi, cwd=f"{P}/{repo}") if lo else git("log", "--oneline", "-n", "5", hi, cwd=f"{P}/{repo}")
    return (f"Job {jid} (tier {tier}, repo {repo}). {kind} from the main guardian (Mason t1270u): {branch} of ashlrai/{repo} is RED at {hi[:10]}.\n"
            f"Last green: {lo[:10] if lo else 'unknown'}. Suspect range {rng}:\n{commits}\n\nFailing check: `{what}`\nOutput tail:\n```\n{scrub(out)[-3500:]}\n```\n\n"
            f"Task: on the current {branch}, make the smallest correct fix so `{what}` passes again (fix the code, not the test, unless the test is wrong). "
            "Run the failing check and the repo's quick checks locally. Do not touch .github or unrelated files. No em dashes. "
            "For a TypeScript check on a repo with tsgo, read the package.json script and run the same project with npx --no-install tsgo once in the foreground: cold tsc runs past 50 min on this Mac. "
            "Ends in one mergeable PR via publish.sh with auto-merge armed (gh pr merge --auto; no --squash on merge-queue repos). Never force-push the default branch.\n")

def revert_pr(repo, branch, lo, hi):
    """Last resort: revert the breaking range on a new branch, open a PR and arm auto-merge."""
    if DRY: log(f"DRY revert {repo} {lo}..{hi}"); return "dry"
    src = f"{P}/{repo}"; wt = f"{WT}/guardian-revert-{repo}"; br = f"guardian/revert-{hi[:8]}"
    git("worktree", "remove", "--force", wt, cwd=src)
    rc, o = git("worktree", "add", "-B", br, wt, f"origin/{branch}", cwd=src)
    if rc: return "worktree-failed"
    rc, o = git("revert", "--no-edit", f"{lo}..{hi}", cwd=wt) if lo else git("revert", "--no-edit", hi, cwd=wt)
    if rc: git("revert", "--abort", cwd=wt); return "revert-conflict"
    rc, o = git("push", "-u", "origin", br, cwd=wt)
    if rc: return "push-failed"
    rc, url = run(["gh", "pr", "create", "-R", f"ashlrai/{repo}", "-B", branch, "-H", br, "-t", f"revert: restore green {branch} (revert {lo[:8]}..{hi[:8]})",
                   "-b", "Main guardian last resort: two fix attempts failed, so this reverts the breaking range. Re-land the change with a fix on top."], cwd=wt)
    if rc: return "pr-failed"
    url = url.strip().splitlines()[-1]; run(["gh", "pr", "merge", "--auto", url], cwd=wt)
    return url

def sweep_repo(repo, S):
    st = S.setdefault(repo, {}); src = f"{P}/{repo}"
    if not os.path.isdir(src): st["state"] = "missing"; return
    branch = default_branch(repo)
    rc, o = git("ls-remote", "origin", f"refs/heads/{branch}", cwd=src, timeout=60)
    if rc or not o.strip(): st["state"] = "ls-remote-failed"; return
    sha = o.split()[0]; st["branch"] = branch
    if sha == st.get("sha") and not FORCE and st.get("state") in ("green", "red"):
        maybe_escalate(repo, st, branch); return
    git("fetch", "-q", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}", cwd=src, timeout=300)
    wt = f"{WT}/guardian-{repo}"
    if not os.path.isdir(wt): git("worktree", "add", "--detach", wt, sha, cwd=src)
    rc, o = git("checkout", "-q", "--detach", "--force", sha, cwd=wt)
    if rc: st["state"] = "checkout-failed"; st["err"] = o[-300:]; return
    git("clean", "-fdq", "-e", "node_modules", cwd=wt)
    t0 = time.time(); ok, what, out = verify(repo, wt, st); dur = int(time.time() - t0)
    if not ok:
        ok2, what2, out2 = verify(repo, wt, st)
        if ok2:
            key = f"{repo}-{re.sub(r'[^a-z0-9]+', '-', what.lower())[:24]}".strip("-")
            jid = f"FIXUP-FLAKY-{key}"
            if not job_done(jid) and enqueue(jid, repo, "work", fix_prompt(jid, repo, branch, "", sha, what, out, "work", "FLAKY check (failed then passed on rerun)")):
                st.setdefault("jobs", []).append(jid)
            ok = True
    st.update(sha=sha, checked=now(), secs=dur)
    if ok:
        if st.get("state") == "red": incident(f"RESOLVED {repo} {branch} green again at {sha[:10]}")
        st.update(state="green", green_sha=sha, fail=None, attempts=0, jobs=[j for j in st.get("jobs", []) if in_queue(j)])
        return
    if st.get("state") != "red": st["red_since"] = now(); st["attempts"] = 0
    st.update(state="red", fail=what, out=scrub(out)[-2000:])
    lo = st.get("green_sha", "")
    if not st.get("key") or st.get("state_key_lo") != lo: st["key"] = f"{repo}-{(lo[:7] or sha[:7])}"; st["state_key_lo"] = lo
    jid = f"FIXUP-MAIN-{st['key']}"
    if not st.get("jobs") or jid not in st["jobs"]:
        if enqueue(jid, repo, "work", fix_prompt(jid, repo, branch, lo, sha, what, out, "work", "FIXUP-MAIN")):
            st.setdefault("jobs", []).append(jid); incident(f"{repo} {branch} RED at {sha[:10]} (check `{what}`, last green {lo[:10] or 'unknown'}); queued {jid}")
    st["cur_job"] = st.get("cur_job") or jid
    maybe_escalate(repo, st, branch)  # busy repos move on every sweep, so the unchanged-SHA path alone never reaches this

def maybe_escalate(repo, st, branch):
    """Main still red: escalate when the current fix job finished, or when the first fix has run past FIX_STALE_S."""
    if st.get("state") != "red": return
    cur = st.get("cur_job")
    if not cur: return
    if (in_queue(cur) or not job_done(cur)) and (st.get("attempts", 0) or red_age(st) < FIX_STALE_S): return
    if DRY: log(f"DRY escalate {repo} from {cur}"); return
    st["attempts"] = st.get("attempts", 0) + 1; lo = st.get("green_sha", ""); sha = st["sha"]
    if st["attempts"] == 1:
        jid = f"FIXUP-MAIN-{st['key']}-r2"; tier = "frontier"
        if enqueue(jid, repo, tier, fix_prompt(jid, repo, branch, lo, sha, st.get("fail", "?"), st.get("out", ""), tier, "FIXUP-MAIN retry (frontier: first fix did not turn main green)")):
            st["jobs"].append(jid); st["cur_job"] = jid; incident(f"{repo} still red after {cur}; escalated to frontier {jid}")
    elif st["attempts"] == 2 and lo:
        url = revert_pr(repo, branch, lo, sha); st["revert"] = url; st["cur_job"] = None
        incident(f"{repo} still red after 2 fixes; revert PR of {lo[:8]}..{sha[:8]}: {url}")
    elif st["attempts"] >= 2:
        # no green SHA, so no revert range, and attempts only kept climbing (phantom sat at 4 for 2 h). New merges change
        # the errors, so start a fresh frontier fix against the current SHA and output. red_since restarts so the stale
        # path does not add an -r2 beside it at once; red_first keeps the real start.
        st.setdefault("red_first", st.get("red_since", now())); st["red_since"] = now(); st["attempts"] = 0
        st["key"] = f"{repo}-{sha[:7]}"; jid = f"FIXUP-MAIN-{st['key']}"; tier = "frontier"
        if enqueue(jid, repo, tier, fix_prompt(jid, repo, branch, lo, sha, st.get("fail", "?"), st.get("out", ""), tier, "FIXUP-MAIN restart (two fixes ran, main still red, no green SHA to revert to; fix every error in the output)")):
            st["jobs"].append(jid); st["cur_job"] = jid; incident(f"{repo} still red after {cur} with no green SHA; restarted with frontier {jid} at {sha[:10]}")

def ci_slug(name):
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:20]

def ci_outcome(jid, repo, branch):
    """(phase, reason) for a FIXUP-CI job: working, pending, failed or landed.

    A repair stays active (working/pending) while it is queued, running or awaiting
    publication, or while its fix PR is open; unreadable evidence stays active so
    uncertainty can never authorize a duplicate repair. Only a published EMPTY
    result, a PR closed without merging, or a finish long past with no publication
    at all proves a failed attempt, and only a merged PR proves the fix landed."""
    if in_queue(jid): return "working", "queued or running"
    if not job_done(jid): return "working", "launch not finished"
    path = f"{R}/{jid}.publish"
    try:
        rows = [l.strip() for l in open(path) if l.startswith("RESULT ")]
        if os.stat(path).st_mtime < os.stat(f"{Q}/run/{jid}.fin").st_mtime:
            return "pending", "publication belongs to an older launch"
    except OSError:
        try: finished = time.time() - os.stat(f"{Q}/run/{jid}.fin").st_mtime
        except OSError: finished = 0
        if finished > 6 * 3600: return "failed", "no publication long after finish"
        return "pending", "finished; awaiting publication"
    result = rows[-1] if rows else ""
    if re.match(r"^RESULT EMPTY(?: |$)", result): return "failed", "published empty result"
    m = re.fullmatch(r"RESULT PR (https://github\.com/ashlrai/" + re.escape(repo) + r"/pull/[1-9][0-9]*)(?: .*)?", result)
    if not m: return "pending", "publication held, incomplete, or unknown"
    rc, o = run(["gh", "pr", "view", m.group(1), "-R", f"ashlrai/{repo}", "--json",
                 "url,state,baseRefName,headRefName,mergedAt,closedAt"], timeout=30)
    if rc: return "pending", "PR status unavailable"
    try:
        pr = json.loads(o)
        if (pr.get("url") != m.group(1) or pr.get("baseRefName") != branch
                or pr.get("headRefName") != f"codex-bridge/{jid}"):
            return "pending", "PR identity does not match job"
    except (ValueError, TypeError, AttributeError):
        return "pending", "PR evidence malformed"
    if pr.get("state") == "OPEN": return "pending", "PR open; awaiting merge"
    if pr.get("state") == "MERGED": return "landed", "merged"
    if pr.get("state") == "CLOSED": return "failed", "PR closed without merging"
    return "pending", "PR state unknown"

CI_FIX_ATTEMPTS = 2  # a third identical repair is an operator question, not another job

def ci_scan(S):
    if time.time() - S.get("_ci_ts", 0) < CI_EVERY and not FORCE: return
    S["_ci_ts"] = time.time(); since = time.time() - 26 * 3600
    for repo in REPOS:
        if ONLY and repo != ONLY: continue
        st = S.setdefault(repo, {}); br = st.get("branch") or default_branch(repo)
        rc, o = run(["gh", "run", "list", "-R", f"ashlrai/{repo}", "-b", br, "-L", "30", "--json", "databaseId,workflowName,conclusion,createdAt,headSha,event"], timeout=60)
        if rc: continue
        try: runs = json.loads(o)
        except Exception: continue
        latest = {}
        for r in runs:  # newest first; only the latest run of each workflow counts
            latest.setdefault(r["workflowName"], r)
        reds = []
        for wf, r in latest.items():
            t = time.mktime(time.strptime(r["createdAt"], "%Y-%m-%dT%H:%M:%SZ")) - time.timezone
            if r["conclusion"] in ("failure", "timed_out", "startup_failure") and t > since: reds.append(r)
        st["ci_red"] = [f"{r['workflowName']}#{r['databaseId']}" for r in reds]
        fixes = st.setdefault("ci_fixes", {})
        for wf in list(fixes):  # a green latest run resolves the failure: clear its repair state, not just its display
            if wf not in {r["workflowName"] for r in reds}:
                if fixes[wf].get("jobs") or fixes[wf].get("review"):
                    incident(f"RESOLVED CI {repo} '{wf}' no longer red; cleared its repair state")
                del fixes[wf]
        for r in reds:
            wf = r["workflowName"]; base = f"FIXUP-CI-{repo}-{ci_slug(wf)}-{str(r['databaseId'])[-6:]}"
            ident = fixes.setdefault(wf, {"jobs": [], "attempts": 0, "wait": None, "review": False, "phases": {}})
            if not ident["jobs"] and (in_queue(base) or job_done(base)):
                ident.update(jobs=[base], attempts=1)  # adopt a repair the previous guardian admitted for this run
            phases = []
            for j in ident["jobs"]:
                phase = ident["phases"].get(j)
                if phase is None:
                    if job_done(j) and pool_lost(j): phase = ("pool", "usage limit killed it before any work")
                    else: phase = ci_outcome(j, repo, br)
                if phase[1] in ("merged", "PR closed without merging", "usage limit killed it before any work"):
                    ident["phases"][j] = phase  # settled evidence is final: never re-query gh or metrics for it
                phases.append(phase)
            if any(p in ("working", "pending") for p, _ in phases):
                ident["wait"] = next(m for p, m in phases if p in ("working", "pending"))
                continue  # one active repair per failure identity: every repeated failure reuses it
            ident["wait"] = None
            last = ident["jobs"][-1] if ident["jobs"] else None
            last_phase, why = phases[-1] if phases else (None, None)
            reason = "fix landed but the failure persisted" if last_phase == "landed" else why
            pool = last is not None and last_phase == "pool" and not last.endswith("-r")
            if last and not pool and ident["attempts"] >= CI_FIX_ATTEMPTS:
                ident["wait"] = f"{ident['attempts']} failed repairs; review needed"
                if not ident.get("review"):
                    ident["review"] = True
                    incident(f"{repo} CI '{wf}' still red after {ident['attempts']} failed repairs ({reason}); "
                             f"holding for operator review instead of a third identical job")
                continue
            jid, tier = (base, "work") if not last else ((last + "-r", "work") if pool else (base + "-r2", "frontier"))
            for _ in range(3):
                if in_queue(jid) or job_done(jid): jid += "-r"  # never reuse an id that carries old receipts
            if in_queue(jid) or job_done(jid):
                ident["wait"] = "no unused repair id; review needed"; continue
            _, logt = run(["gh", "run", "view", str(r["databaseId"]), "-R", f"ashlrai/{repo}", "--log-failed"], timeout=90)
            p = (f"Job {jid} (tier {tier}, repo {repo}). FIXUP-CI from the main guardian (Mason t1270u): the daily CI workflow '{r['workflowName']}' "
                 f"failed on {br} at {r['headSha'][:10]} (run https://github.com/ashlrai/{repo}/actions/runs/{r['databaseId']}).\nFailed log tail:\n```\n{scrub(logt)[-3500:]}\n```\n\n"
                 "Task: find the root cause (real bug, flaky test, or broken script) and make the smallest correct fix on the current default branch. "
                 "If it is a flaky test, make it deterministic rather than skipping it. Do not edit .github workflows unless the workflow itself is the bug. No em dashes. "
                 "Ends in one mergeable PR via publish.sh with auto-merge armed (gh pr merge --auto; no --squash on merge-queue repos). Never force-push the default branch.\n")
            if enqueue(jid, repo, tier, p):
                st.setdefault("ci_jobs", []).append(jid); ident["jobs"].append(jid)
                if not pool: ident["attempts"] += 1
                if last: incident(f"{repo} CI '{wf}' still red ({reason}); escalated to {tier} {jid}")
        st["ci_jobs"] = [j for j in st.get("ci_jobs", []) if in_queue(j)]

UPKEEP_EVERY = 24 * 3600
UPKEEP_SKIP = {"ashlar-landing", "measurably"}   # Security 06:20 ET Nov 2: repo-not-allowlisted in publish.sh; no UPKEEP jobs until allowlisted
def upkeep(S):
    """Mason t1272u: regular docs, release and website upkeep jobs per repo, routed through the shared pool (normal priority)."""
    day = time.strftime("%Y%m%d")
    for repo in REPOS:
        if ONLY and repo != ONLY: continue
        if repo in UPKEEP_SKIP: continue
        st = S.setdefault(repo, {})
        if time.time() - st.get("_upkeep_ts", 0) < UPKEEP_EVERY or st.get("state") != "green": continue
        st["_upkeep_ts"] = time.time(); src = f"{P}/{repo}"; br = st.get("branch", "main")
        rc, tag = git("describe", "--tags", "--abbrev=0", f"origin/{br}", cwd=src)
        if rc != 0:  # phantom-secrets tags sit off main, so describe fails and its release job never queued: use the newest version tag
            rc, tag = git("tag", "--list", "v*", "--sort=-v:refname", cwd=src)
            tag = (tag.split() or [""])[0]; rc = rc if tag else 1
        rc2, n = git("rev-list", "--count", f"{tag.strip()}..origin/{br}" if rc == 0 else f"origin/{br}", cwd=src)
        n = int(n.strip() or 0) if rc2 == 0 else 0
        common = (" Hard limits: no Vercel project deletion, never touch the CMP Vercel account, no DNS or nameserver changes, no billing changes, "
                  "no force-push to default branches, never touch ~/.codex auth. No em dashes. Ends in one mergeable PR via publish.sh with auto-merge armed (gh pr merge --auto).\n")
        jobs = [(f"RQ-UPKEEP-DOCS-{repo}-{day}", "work", f"Bring README, docs and CHANGELOG of ashlrai/{repo} in line with the code on {br}: fix stale commands, flags, screenshots text and feature lists; add missing CHANGELOG entries for merged work.")]
        if rc == 0 and n >= 15:
            jobs.append((f"RQ-UPKEEP-REL-{repo}-{day}", "work", f"ashlrai/{repo} has {n} commits since {tag.strip()}. Open a release PR (version bump + CHANGELOG) using the repo's sanctioned release scripts/workflow so the tag and GitHub release are produced on merge."))
        if repo in ("ashlar-landing", "measurably"):
            jobs.append((f"RQ-UPKEEP-WEB-{repo}-{day}", "work", f"Sync website copy and feature pages in ashlrai/{repo} with what shipped this week across Phantom and its supporting repos (read their CHANGELOGs). Keep it accurate; no invented claims."))
        for jid, tier, task in jobs:
            enqueue(jid, repo, tier, f"Job {jid} (tier {tier}, repo {repo}). Upkeep from the main guardian (Mason t1272u). {task}{common}")

def write_status(S, note=""):
    L = [f"# Main guardian status ({now()} ET)", "", f"{note}".strip(), "",
         "| repo | branch | last SHA checked | state | checked | failing check | open fix jobs | nightly CI red |", "|---|---|---|---|---|---|---|---|"]
    for repo in REPOS:
        st = S.get(repo, {})
        jobs = [j for j in st.get("jobs", []) + st.get("ci_jobs", []) if in_queue(j)]
        fixes = st.get("ci_fixes", {}); ci = []
        for entry in st.get("ci_red", []):  # a red workflow carries its repair's state so the table shows why it waits
            wait = fixes.get(entry.rsplit("#", 1)[0], {}).get("wait")
            ci.append(f"{entry} ({wait})" if wait else entry)
        L.append(f"| {repo} | {st.get('branch','?')} | {st.get('sha','')[:10]} | {st.get('state','?')} | {st.get('checked','')} | {st.get('fail') or ''} | {', '.join(jobs)} | {'; '.join(ci)} |")
    L += ["", "Kill switch: touch ~/.ashlr-runs/queue/MAIN_GUARDIAN_OFF. Log: ~/.ashlr-runs/guardian/guardian.log. Script: bin/main-guardian.py (launchd ai.ashlr.main-guardian)."]
    open(STATUS, "w").write("\n".join(L) + "\n")

def main():
    os.makedirs(G, exist_ok=True); S = load_state()
    lk = open(G + "/lock", "w")
    try: fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: return
    if os.path.exists(Q + "/MAIN_GUARDIAN_OFF"): write_status(S, "OFF (kill switch present)"); return
    if os.path.exists(R + "/PAUSE") or free_ram_gb() < 8:
        write_status(S, f"Skipped this run: memguard PAUSE or low RAM ({free_ram_gb():.0f} GB free)"); log("skip: memory"); return
    try: refront()
    except Exception as e: log(f"refront error {e!r}")
    for repo in REPOS:
        if ONLY and repo != ONLY: continue
        if os.path.exists(R + "/PAUSE") or os.path.exists(Q + "/MAIN_GUARDIAN_OFF"): log("stop mid-sweep"); break
        try: sweep_repo(repo, S)
        except Exception as e: log(f"{repo} error {e!r}"); S.setdefault(repo, {})["state"] = "error"
        save_state(S)
    try: ci_scan(S)
    except Exception as e: log(f"ci_scan error {e!r}")
    try: upkeep(S)
    except Exception as e: log(f"upkeep error {e!r}")
    save_state(S); write_status(S); log("sweep done")
if __name__ == "__main__": main()
