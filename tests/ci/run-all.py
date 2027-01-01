#!/usr/bin/env python3
"""Run every suite CI runs, several at a time, on a developer machine.

The list comes from list-suites.sh and each suite goes through run-suite.sh, the
same two scripts the CI workflow calls, so the two cannot drift apart. This repo's
.claude/git-checks runs it. Usage: python3 tests/ci/run-all.py
Env: CHECK_SUITES_JOBS  suites run at once (default 4)
Prints one line per suite, then the output of each failing one and their names.
Exit 0 only when at least one suite ran and every suite passed; 1 otherwise.
"""
import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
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


def run_suite(suite, log, env):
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
    start = time.monotonic()
    print(f"run-all: {len(suites)} suites, {jobs} at a time", flush=True)
    failures = []
    with tempfile.TemporaryDirectory() as logs, concurrent.futures.ThreadPoolExecutor(jobs) as pool:
        running = {}
        for i, suite in enumerate(suites):
            log = os.path.join(logs, f"{i}.log")
            running[pool.submit(run_suite, suite, log, env)] = (suite["name"], log)
        for done in concurrent.futures.as_completed(running):
            name, log = running[done]
            code, seconds = done.result()
            if code == 0:
                print(f"ok   - {name} ({seconds:.0f}s)", flush=True)
            else:
                print(f"FAIL - {name} (exit {code}, {seconds:.0f}s)", flush=True)
                with open(log, encoding="utf-8", errors="replace") as fh:
                    failures.append((name, fh.read()))
        for name, output in failures:
            print(f"\n----- output of {name} -----\n{output.rstrip()}")
    # run-checks.sh keeps only the tail of the output, so the names and failed cases go last.
    print()
    for name, output in failures:
        lines = [ln for ln in output.splitlines() if re.match(r"\s*(FAIL|not ok)\b", ln)]
        for ln in lines[:5]:
            print(f"{name}: {ln.strip()}")
    print(f"passed: {len(suites) - len(failures)}  failed: {len(failures)}  ({time.monotonic() - start:.0f}s)")
    if failures:
        print("failed suites: " + " ".join(sorted(n for n, _ in failures)))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
