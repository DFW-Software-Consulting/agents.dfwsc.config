#!/usr/bin/env python3
"""Does Craft Stack ask about the Brain task in this conversation? One rule, three users:
brain-task-reminder.sh, brain-pr-ask-gate.sh and the craft-brain plugin's craft-asks.sh.

Craft writes <project>/.craft/runtime/<key>.state.json, key = the first 32 hex characters of
sha256("claude:" + session id). It handles pushes and PRs when that JSON has an object `brainAsk`
whose `push` is a number of 1 or more (a `brainAsk` without `push` is an older engine).
`brainAsk.signal` is not required: it is often still false during the first turn.

CLI:  _craft_brain_ask.py --session <id> [dir...]
      _craft_brain_ask.py --payload [dir...]   (session id and cwd from the hook JSON on stdin)
Prints "craft" and exits 0 when Craft handles it, else prints nothing and exits 1.

<project> is looked for at: CLAUDE_PROJECT_DIR, CRAFT_PROJECT_ROOT, the given dirs and the payload
cwd; for each, its checkout root and nearest folder with .craft/config.json; then the main checkout
and linked worktrees of those checkouts. Only that one file name is looked up; no folder is scanned.
Anything wrong (no file, a link, not a regular file, too large, bad JSON, no session id) means
"not handled". Writes nothing, no network. Python 3 standard library only.
"""
import sys

sys.dont_write_bytecode = True
import hashlib
import json
import os
import stat
import subprocess
import time

MAX_BYTES = 4 * 1024 * 1024
MAX_UP = 64        # parent folders walked from one starting folder
MAX_ROOTS = 128    # candidate project folders
GIT_SECONDS = 2.0  # all git calls together


def state_says_craft(path):
    """True when this state file carries the marker. Never follows a link or blocks on a pipe."""
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return False
            raw = f.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            return False
        push = json.loads(raw.decode("utf-8-sig"))["brainAsk"]["push"]
        return type(push) in (int, float) and push >= 1
    except Exception:
        return False


def near(start):
    """The folder itself, its checkout root and its nearest Craft project: (folders, checkout or None)."""
    found, checkout, config = [start], None, None
    d = start
    for _ in range(MAX_UP):
        if checkout is None and os.path.exists(os.path.join(d, ".git")):
            checkout = d
        if config is None and os.path.isfile(os.path.join(d, ".craft", "config.json")):
            config = d
        parent = os.path.dirname(d)
        if parent == d or (checkout and config):
            break
        d = parent
    return found + [x for x in (checkout, config) if x], checkout


def worktrees(checkout, deadline):
    """The main checkout and linked worktrees Git lists for this checkout."""
    left = deadline - time.monotonic()
    if left <= 0:
        return []
    env = {k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR")}
    try:
        out = subprocess.run(["git", "-C", checkout, "worktree", "list", "--porcelain", "-z"], env=env,
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             timeout=left, check=True).stdout
    except Exception:
        return []
    return [os.fsdecode(x[9:]) for x in out.split(b"\0") if x.startswith(b"worktree ")]


def handles(session, dirs):
    if not isinstance(session, str) or not session:
        return False
    try:
        name = hashlib.sha256(("claude:" + session).encode("utf-8")).hexdigest()[:32] + ".state.json"
        starts = [os.environ.get("CLAUDE_PROJECT_DIR"), os.environ.get("CRAFT_PROJECT_ROOT")] + list(dirs)
        seen, checkouts = set(), []

        def check(folder):
            if folder in seen or len(seen) >= MAX_ROOTS:
                return False
            seen.add(folder)
            return state_says_craft(os.path.join(folder, ".craft", "runtime", name))

        for start in starts:
            if not isinstance(start, str) or not start or not os.path.isabs(start):
                continue
            folders, checkout = near(os.path.normpath(start))
            if any(check(f) for f in folders):
                return True
            if checkout and checkout not in checkouts:
                checkouts.append(checkout)
        # Only now ask Git, once per repository.
        deadline, listed = time.monotonic() + GIT_SECONDS, set()
        for checkout in checkouts:
            if checkout in listed:
                continue
            trees = worktrees(checkout, deadline)
            listed.update(trees)
            if any(check(t) for t in trees):
                return True
    except Exception:
        pass
    return False


def main(argv):
    if len(argv) >= 2 and argv[0] == "--session":
        session, dirs = argv[1], argv[2:]
    elif argv and argv[0] == "--payload":
        d = json.load(sys.stdin)
        session, dirs = d.get("session_id"), [d.get("cwd")] + argv[1:]
    else:
        return 1
    if not handles(session, dirs):
        return 1
    print("craft")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        sys.exit(1)
