#!/usr/bin/env python3
"""Run every suite CI runs, several at a time, on a developer machine.

The list comes from list-suites.sh and each suite goes through run-suite.sh, the
same two scripts the CI workflow calls, so the two cannot drift apart. This repo's
.claude/git-checks runs it. Usage: python3 tests/ci/run-all.py
Env: CHECK_SUITES_JOBS  suites run at once (default 4)
     CLAUDE_CHECKS_TIMEOUT  run-checks.sh's limit (default 900); the run stops a
                            little before it, so the slow suites can be named
On that limit, SIGINT or SIGTERM nothing new starts and the running suites are stopped.
Prints one line per suite, then the output of each failing one and their names.
Exit 0 only when at least one suite ran and every suite passed; 1 otherwise.
"""
import concurrent.futures
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(os.path.dirname(here))

# What the CI jobs have. gh comes with the hosted image; run-wt-reap-tests.sh needs it.
TOOLS = ("bash", "git", "jq", "node", "python3", "gh")
# Set by an agent session or a git hook; a CI job has none of them.
SCRUB = re.compile(r"^(CLAUDE|XDG_(CONFIG|DATA|STATE|CACHE)_HOME$|GIT_(DIR|WORK_TREE|INDEX_FILE)$)")


def tool_problems():
    problems = [f"missing tool: {t} (CI has it; install it)" for t in TOOLS if not shutil.which(t)]
    workflow = os.path.join(root, ".github", "workflows", "ci.yml")
    if problems or not os.path.isfile(workflow):
        return problems
    with open(workflow, encoding="utf-8") as fh:
        wanted = re.search(r"node-version: *['\"]?(\d+)", fh.read())
    found = subprocess.run(["node", "--version"], capture_output=True, text=True).stdout.strip()
    have = re.match(r"v(\d+)", found)
    if wanted and (not have or int(have[1]) < int(wanted[1])):
        problems.append(f"missing tool: node {wanted[1]} as in CI (found {found or 'unknown'})")
    return problems


def run_suite(suite, log, env, stop):
    if stop.is_set():
        return None
    start = time.monotonic()
    try:
        with open(log, "wb") as fh:
            code = subprocess.run(
                ["bash", os.path.join(here, "run-suite.sh"), suite["kind"], suite["path"]],
                stdin=subprocess.DEVNULL, stdout=fh, stderr=subprocess.STDOUT,
                env=dict(env, SUITE_NAME=suite["name"]),
            ).returncode
    except OSError as e:
        with open(log, "a", encoding="utf-8") as fh:
            fh.write(f"could not start: {e}\n")
        code = 127
    return code, time.monotonic() - start


def kill_started(marker, sig):
    """Signal every process that inherited this run's marker: the suites this runner
    started and their children, even reparented ones, and nothing else."""
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{pid}/environ", "rb") as fh:
                if marker in fh.read().split(b"\0"):
                    os.kill(int(pid), sig)
        except OSError:
            pass


def time_limit():
    try:
        limit = float(os.environ.get("CLAUDE_CHECKS_TIMEOUT", "900"))
    except ValueError:
        limit = 900.0
    limit = limit if 0 < limit < float("inf") else 900.0
    return limit - min(30.0, limit / 10)


def main():
    problems = tool_problems()
    if problems:
        print("\n".join(problems))
        return 1
    listed = subprocess.run(["bash", os.path.join(here, "list-suites.sh"), root],
                            capture_output=True, text=True)
    if listed.returncode != 0:
        print(f"run-all: list-suites.sh failed (exit {listed.returncode}): {listed.stderr.strip()}")
        return 1
    suites = json.loads(listed.stdout)
    if not suites:
        print("run-all: the suite list is empty")
        return 1
    try:
        jobs = max(1, int(os.environ.get("CHECK_SUITES_JOBS", "4")))
    except ValueError:
        jobs = 4
    env = {k: v for k, v in os.environ.items() if not SCRUB.match(k)}
    env.pop("GITHUB_STEP_SUMMARY", None)
    env["SUITES_RUN_SEPARATELY"] = "1"  # every suite is listed, so none runs another
    run_id = f"{os.getpid()}-{time.monotonic_ns()}"
    env["CHECK_SUITES_RUN"] = run_id
    marker = f"CHECK_SUITES_RUN={run_id}".encode()
    limit = time_limit()
    stop = threading.Event()
    signals = []
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda number, _frame: signals.append(signal.Signals(number).name))
    start = time.monotonic()
    print(f"run-all: {len(suites)} suites, {jobs} at a time", flush=True)
    failures = []
    with tempfile.TemporaryDirectory() as logs, concurrent.futures.ThreadPoolExecutor(jobs) as pool:
        running = {}
        for number, suite in enumerate(suites):
            log = os.path.join(logs, f"{number}.log")
            running[pool.submit(run_suite, suite, log, env, stop)] = (suite["name"], log)
        pending, stopped, not_started, kills = set(running), [], 0, 0
        while pending:
            done, pending = concurrent.futures.wait(pending, timeout=0.2)
            late = time.monotonic() - start >= limit
            if not stop.is_set() and (signals or late):
                stop.set()
                why = signals[0] if signals else f"time limit of {limit:.0f}s"
                stopped = [running[f][0] for f in running if f.running() or f in done]
            for future in done:
                name, log = running[future]
                result = future.result()
                if result is None:
                    not_started += 1
                    continue
                code, seconds = result
                cut = stop.is_set() and name in stopped
                if code == 0 and not cut:
                    print(f"ok   - {name} ({seconds:.0f}s)", flush=True)
                    continue
                if cut and not signals:
                    line = f"TIMEOUT - {name} (after {seconds:.0f}s)"
                elif cut:
                    line = f"STOPPED - {name} (after {seconds:.0f}s)"
                elif code == 124:
                    line = f"FAIL - {name} (timed out, exit 124, after {seconds:.0f}s)"
                else:
                    line = f"FAIL - {name} (exit {code}, {seconds:.0f}s)"
                print(line, flush=True)
                with open(log, encoding="utf-8", errors="replace") as fh:
                    failures.append((name, fh.read(), line))
            if stop.is_set() and pending:
                kill_started(marker, signal.SIGTERM if kills < 10 else signal.SIGKILL)
                kills += 1
        for name, output, _ in failures:
            print(f"\n----- output of {name} -----\n{output.rstrip()}")
    # run-checks.sh keeps only the tail of the output, so the names and failed cases go last.
    print()
    for name, output, _ in failures:
        lines = [ln for ln in output.splitlines() if re.match(r"\s*(FAIL|not ok)\b", ln)]
        for ln in lines[:5]:
            print(f"{name}: {ln.strip()}")
    if stop.is_set():
        for _, _, line in failures:
            if not line.startswith("FAIL"):
                print(line)
        print(f"run-all: stopped by {why}; {not_started} suites not started")
    print(f"passed: {len(suites) - len(failures) - not_started}  failed: {len(failures)}  ({time.monotonic() - start:.0f}s)")
    if failures:
        print("failed suites: " + " ".join(sorted(f[0] for f in failures)))
    return 1 if failures or stop.is_set() else 0


if __name__ == "__main__":
    sys.exit(main())
