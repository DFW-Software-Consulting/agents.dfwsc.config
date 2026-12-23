#!/usr/bin/env python3
"""Whether Craft Stack already passed every detected check on this source.

Asks `craft-stack run passed` (read-only); receipts are never parsed and the
source hash is never recomputed here. All or nothing: a later command may need
the ignored output of an earlier one, so either every command is reused or every
command runs. Any doubt means they all run. Standard library only.

The caller has already checked that the tree is clean. Craft's source hash
covers the tracked files except .craft/{runtime,runs,engine,queues} and the
change records in <context>/changes, and it ignores file modes, so nothing is
reused when:
  - a tracked file is under one of those .craft folders
  - a tracked file, change records included, is missing from disk or changed
    there (content or mode: ctime) after a check's receipt was written
  - the changes folder (or, when it is gone, its nearest parent) changed after
    a receipt: the only trace of a deleted or renamed record
  - a line is `context lint`, which also reads Git history (covered by neither)
The runner also never calls this when HEAD's stamp, or any stamp with the same
tree, did not pass. Not compared, by Craft or here: environment, node, node_modules, ignored
files and Git history.
A mode or change-record edit made while Craft's checks were running is not detected: the receipt is written at the end and has no start time.
CLAUDE_CHECKS_REUSE=0 turns reuse off.

The engine is the installed craft-stack plugin's (from installed_plugins.json
under CLAUDE_CONFIG_DIR, else ~/.claude). .craft/engine is used only when that
list is missing, names no craft-stack install for this repo or the user, or the
installed engine file does not exist. A list or engine that cannot be read
means no reuse.

Env for tests: CLAUDE_CHECKS_ENGINE (path to craft-stack.mjs, the only
candidate when set), CLAUDE_CHECKS_REUSE_TIMEOUT (seconds, at most 20).
"""
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import tempfile

import _checks_stamp as cs

QUERY_SECONDS = 20.0
PLUGIN = "craft-stack@craft-stack"
# No operators, variables, globs, redirects, escapes or comments.
_PLAIN = re.compile(r"[A-Za-z0-9_./:=,@%+ \t'\"-]+")
_UNHASHED = (".craft/runtime", ".craft/runs", ".craft/engine", ".craft/queues")


def _argv(line):
    if not _PLAIN.fullmatch(line):
        return None
    try:
        words = shlex.split(line)
    except ValueError:
        return None
    if not words or "=" in words[0]:
        return None
    if any(a == "context" and b == "lint" for a, b in zip(words, words[1:])):
        return None
    return words


def _regular(path):
    try:
        return stat.S_ISREG(os.lstat(path).st_mode)
    except OSError:
        return False


def _load(path):
    with open(path, encoding="utf-8-sig") as fh:
        return json.load(fh)


def _engine(root):
    """The one engine to ask, or None."""
    override = os.environ.get("CLAUDE_CHECKS_ENGINE")
    if override:
        return override if _regular(override) else None
    found = []
    home = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
    list_path = os.path.join(home, "plugins", "installed_plugins.json")
    try:
        if os.path.lexists(list_path):
            listed = _load(list_path)
            entries = listed["plugins"].get(PLUGIN, [])
        else:
            entries = []
        here = [os.path.realpath(p) for p in (root, cs.main_checkout(root)) if p]
        local = [e for e in entries if e.get("scope") in ("local", "project")
                 and e.get("projectPath") and os.path.realpath(e["projectPath"]) in here]
        local.sort(key=lambda e: here.index(os.path.realpath(e["projectPath"])))
        for e in (local or [e for e in entries if e.get("scope") == "user"])[:1]:
            found.append(os.path.join(e["installPath"], "bin", "craft-stack.mjs"))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    found.append(os.path.join(root, ".craft", "engine", "bin", "craft-stack.mjs"))
    # Only an absent file gives way; the first other one is the engine or none is.
    for path in found:
        try:
            mode = os.lstat(path).st_mode
        except FileNotFoundError:
            continue
        except OSError:
            return None
        return path if stat.S_ISREG(mode) else None
    return None


def _query_one(node, engine, root, seconds):
    """The engine's answer, or None. A hung engine is killed with its group."""
    with tempfile.TemporaryFile() as out:
        p = subprocess.Popen(
            [node, engine, "run", "passed", "--project", root], cwd=root,
            stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            code = p.wait(timeout=seconds)
        finally:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
            p.wait()
        if code != 0:
            return None
        out.seek(0)
        data = json.loads(out.read().decode("utf-8"))
    # A malformed entry raises where it is read, which also means no reuse.
    return data["checks"] if data.get("sourceHash") else None


def _query(root):
    node = shutil.which("node")
    if not node:
        return None
    try:
        seconds = float(os.environ.get("CLAUDE_CHECKS_REUSE_TIMEOUT", QUERY_SECONDS))
    except ValueError:
        seconds = QUERY_SECONDS
    if not 0 < seconds <= QUERY_SECONDS:
        seconds = QUERY_SECONDS
    engine = _engine(root)
    if not engine:
        return None
    try:
        return _query_one(node, engine, root, seconds)
    except (OSError, ValueError, KeyError, AttributeError, subprocess.SubprocessError):
        return None


def _newest_change(root):
    """Latest ctime_ns of the tracked files and the change-record folder, or None
    when the hash cannot stand for the committed files."""
    folder = "docs/context"
    value = (_load(os.path.join(root, ".craft", "config.json")).get("context") or {}).get("directory")
    if isinstance(value, str) and value.strip():
        folder = value.strip().replace("`", "")
    records = os.path.join(root, folder, "changes")
    while not os.path.lexists(records) and records != os.path.dirname(records):
        records = os.path.dirname(records)
    newest = os.lstat(records).st_ctime_ns
    listed = subprocess.run(
        ["git", "-C", root, "ls-files", "-z", "--cached"],
        stdin=subprocess.DEVNULL, capture_output=True, timeout=QUERY_SECONDS, check=True,
    ).stdout
    for raw in filter(None, listed.split(b"\0")):
        path = os.fsdecode(raw)
        if any(path == u or path.startswith(u + "/") for u in _UNHASHED):
            return None
        newest = max(newest, os.lstat(os.path.join(root, path)).st_ctime_ns)
    return newest


def source_state(root):
    """Stat the source files Craft hashes, including transient edits."""
    config = os.path.join(root, ".craft", "config.json")
    if not _regular(config):
        return None
    try:
        folder = "docs/context"
        value = (_load(config).get("context") or {}).get("directory")
    except (OSError, ValueError, AttributeError, TypeError):
        return None
    if isinstance(value, str) and value.strip():
        folder = value.strip().replace("`", "")
    records = os.path.join(root, folder, "changes")
    while not os.path.lexists(records) and records != os.path.dirname(records):
        records = os.path.dirname(records)
    try:
        listed = subprocess.run(
            ["git", "-C", root, "ls-files", "-z", "--cached"],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=QUERY_SECONDS,
            check=True,
        ).stdout
        paths = [os.fsdecode(raw) for raw in listed.split(b"\0") if raw]
        if any(path == u or path.startswith(u + "/") for path in paths
               for u in _UNHASHED):
            return None
        state = {}
        for path in paths + [records]:
            try:
                st = os.lstat(os.path.join(root, path) if path != records else path)
                state[path] = (st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
            except OSError:
                state[path] = None
        return state
    except (OSError, subprocess.SubprocessError):
        return None


def source_changed(root, before):
    """Whether a tracked source or change-record directory changed since before."""
    return before is not None and source_state(root) != before


def _passed_before(root, receipt, newest):
    """True when the receipt is a file under .craft/runs, written no earlier than
    the last change to any covered file."""
    if not isinstance(receipt, str) or not receipt.startswith(".craft/runs/") \
            or ".." in receipt.split("/"):
        return False
    try:
        st = os.lstat(os.path.join(root, receipt))
    except OSError:
        return False
    return stat.S_ISREG(st.st_mode) and st.st_mtime_ns >= newest


def reusable(root, cmds):
    """{command line: {"runId", "receipt"}} for every line, or {} to run them all."""
    if os.environ.get("CLAUDE_CHECKS_REUSE") == "0" or not cmds \
            or not _regular(os.path.join(root, ".craft", "config.json")):
        return {}
    wanted = {c: _argv(c) for c in cmds}
    if not all(wanted.values()):
        return {}
    checks = _query(root)
    if not checks:
        return {}
    newest = _newest_change(root)
    if newest is None:
        return {}
    out = {}
    for cmd, argv in wanted.items():
        same = [c for c in checks if argv == [c["command"], *c["args"]]]
        if not same or not all(
            c["status"] == "passed" and isinstance(c.get("runId"), str)
            and _passed_before(root, c.get("receipt"), newest) for c in same
        ):
            return {}
        out[cmd] = {"runId": same[0]["runId"], "receipt": same[0]["receipt"]}
    return out
