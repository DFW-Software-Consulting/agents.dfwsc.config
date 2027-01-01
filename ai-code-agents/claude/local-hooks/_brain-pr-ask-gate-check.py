#!/usr/bin/env python3
"""Helper for brain-pr-ask-gate.sh (Stop). Reads the Stop payload on stdin; env BRAIN_PR_ASK_DIR is
the marker directory. Python 3 standard library only.

Acts for the main session only (no agent_id, stop_hook_active not true, event Stop or absent).
Pending markers of the payload's session are flipped to state=asked with an atomic rewrite, then
one block is printed, unless Craft Stack asks in this conversation (_craft_brain_ask.py): then
nothing is printed and they stay pending. Old markers (over 7 days) of any session are removed.
Any error prints nothing.
"""
import sys

sys.dont_write_bytecode = True
import json
import os
import re
import time

PREFIX = "brain-pr-ask-"
MAX_AGE = 7 * 86400
MAX_BYTES = 4096
SAFE = re.compile(r"[^A-Za-z0-9._/:#@+-]")


def read_marker(path):
    """dict of the marker's key=value lines, or None when unreadable or not a marker."""
    try:
        with open(path, "rb") as f:
            raw = f.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            return None
        text = raw.decode("utf-8")
    except Exception:
        return None
    kv = {}
    for line in text.split("\n"):
        if "=" in line:
            k, v = line.split("=", 1)
            kv.setdefault(k, v)
    if kv.get("state") not in ("pending", "asked") or not kv.get("branch") or not kv.get("session"):
        return None
    return kv


def flip(path, kv):
    """Rewrite the marker with state=asked via temp file and rename. True on success."""
    tmp = "%s.%d.tmp" % (path, os.getpid())
    try:
        lines = ["state=asked"] + ["%s=%s" % (k, v) for k, v in kv.items() if k != "state"]
        with open(tmp, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        os.replace(tmp, path)
        return True
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass
        return False


def craft_asks(sid, dirs):
    """True when Craft Stack asks instead. A missing or broken reader means False."""
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import _craft_brain_ask
        return _craft_brain_ask.handles(sid, dirs)
    except Exception:
        return False


def main():
    d = json.load(sys.stdin)
    if not isinstance(d, dict) or d.get("agent_id") or d.get("stop_hook_active") is True:
        return
    ev = d.get("hook_event_name")
    if ev is not None and ev != "Stop":
        return
    sid = d.get("session_id")
    mdir = os.environ.get("BRAIN_PR_ASK_DIR", "")
    if not isinstance(sid, str) or not sid or not mdir or not os.path.isdir(mdir):
        return
    key = re.sub(r"[^A-Za-z0-9_-]", "_", sid)[:100]
    now = time.time()
    pending = []
    for name in sorted(os.listdir(mdir)):
        if not name.startswith(PREFIX) or not name.endswith(".marker"):
            continue
        path = os.path.join(mdir, name)
        try:
            if os.path.islink(path) or not os.path.isfile(path):
                continue
            if now - os.path.getmtime(path) > MAX_AGE:
                os.unlink(path)
                continue
        except Exception:
            continue
        if not name.startswith(PREFIX + key + "-"):
            continue
        kv = read_marker(path)
        if kv is None or kv.get("session") != key or kv.get("state") != "pending":
            continue
        pending.append((path, kv))
    if not pending or craft_asks(sid, [d.get("cwd")] + [kv.get("repo") for _, kv in pending]):
        return
    flipped = [kv for path, kv in pending if flip(path, kv)]   # before printing: never a loop
    if not flipped:
        return
    items = []
    for kv in flipped:
        br = SAFE.sub("?", kv.get("branch", ""))[:100]
        url = SAFE.sub("?", kv.get("url", ""))[:200]
        task = SAFE.sub("?", kv.get("task", "none"))[:40]
        items.append("branch %s%s%s" % (br, " (PR %s)" % url if url else "",
                                        ", saved Brain task %s" % task if task != "none" else ""))
    reason = (
        "brain-pr-ask: a pull request was opened this session: " + "; ".join(items) + ". "
        "Run brain-task-sync find (read-only) for each. If a Brain task matches (the saved one or a candidate) and "
        "the user owns it, ask the user: \"Do you want us to update Brain task <id and title> with where we are?\" "
        "and write nothing to the Brain until they say yes (then run brain-task-sync pr with confirmed=yes). "
        "If the task is owned by someone else, report that in one line and never write. "
        "If there is no Brain project or no candidate task, say so in one line. "
        "If the user was already asked about this PR's Brain task in this conversation, do not ask again; end the turn. "
        "This is the only follow-up; do not ask again. "
        "If the brain-task-sync skill is not available in this session, end the turn and say nothing about it."
    )
    print(json.dumps({"decision": "block", "reason": reason}))


try:
    main()
except BaseException:
    pass
sys.exit(0)
