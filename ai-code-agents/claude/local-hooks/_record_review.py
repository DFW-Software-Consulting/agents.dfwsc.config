#!/usr/bin/env python3
"""Logic for record-review.sh: record a code review of the current commit, or
check whether the commit has a valid one (see _review_stamp.py for the record
and the validity rule).

Usage: _record_review.py --dir <path> --report <file> --reviewer <text>
       _record_review.py --check [--dir <path>]

Stdout is exactly one JSON object. Statuses and exit codes:
  recorded   exit 0 (passing verdict) or 1 (not passing)   record written
  error      exit 2   nothing written (not a repo, no commits, no or ambiguous
                      verdict, reviewed-head marker for another commit, bad
                      arguments, stamp directory problem, unexpected failure)
  dirty      exit 3   nothing written (uncommitted or untracked files)
  --check:   exit 0 valid, 1 not valid, 2 error; read-only
The branch base comes from the checks gate's own branch_base(), so the record and
the gate agree on it.
"""
import importlib.util
import json
import os
import re
import sys

sys.dont_write_bytecode = True
_here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _here)
import _review_stamp as rs  # noqa: E402
import _run_checks as rc  # noqa: E402  git(), dirty_paths(), emit()


class Fail(Exception):
    pass


def load_gate():
    """The checks gate module (for branch_base and its git helpers)."""
    spec = importlib.util.spec_from_file_location("_checks_gate_check", os.path.join(_here, "_checks-gate-check.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def parse_args(argv):
    opts = {"dir": ".", "report": None, "reviewer": None, "check": False}
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--check":
            opts["check"] = True
            i += 1
        elif a in ("--dir", "--report", "--reviewer") and i + 1 < len(argv):
            opts[a[2:]] = argv[i + 1]
            i += 2
        else:
            raise Fail(f"unknown or incomplete argument: {a}")
    return opts


def repo_facts(d):
    if not os.path.isdir(d):
        raise Fail(f"not a directory: {d}")
    code, out = rc.git(d, "rev-parse", "--show-toplevel")
    if code != 0:
        raise Fail("not a git repository")
    root = out.strip()
    code, out = rc.git(root, "rev-parse", "--verify", "-q", "HEAD^{commit}")
    if code != 0:
        raise Fail("repository has no commits")
    head = out.strip()
    tree = rc.git(root, "rev-parse", "HEAD^{tree}")[1].strip()
    git_dir = rc.git(root, "rev-parse", "--absolute-git-dir")[1].strip()
    if not (head and tree and git_dir):
        raise Fail("cannot read the repository")
    return root, head, tree, git_dir


def make_base(gate, root):
    """-> a function returning the branch base (looked up once), like the gate's."""
    cur = gate.gg.git(root, "symbolic-ref", "--short", "-q", "HEAD")
    remote = (gate.gg.git(root, "config", f"branch.{cur}.remote") if cur else None) or "origin"
    return gate.lazy_base(root, remote)


def clean_reviewer(text):
    s = re.sub(r"[\x00-\x1f\x7f]+", " ", text or "")
    s = re.sub(r"\s+", " ", s).strip()
    if not s:
        raise Fail("--reviewer needs the name of the reviewer")
    return s[:120]


def check(opts):
    root, head, tree, git_dir = repo_facts(opts["dir"])
    ev = rs.evaluate(git_dir, root, head, tree, make_base(load_gate(), root), fp_timeout=60.0)
    obj = {"head": head, "valid": ev["valid"], "reason": ev["reason"], "by": ev["by"],
           "verdict": ev["verdict"], "record": ev["record"]}
    return rc.emit(obj, 0 if ev["valid"] else 1)


def record(opts):
    if not opts["report"]:
        raise Fail("--report <file> is required")
    reviewer = clean_reviewer(opts["reviewer"])
    root, head, tree, git_dir = repo_facts(opts["dir"])
    path = opts["report"]
    if not os.path.isfile(path):
        raise Fail(f"report is not a readable file: {path}")
    try:
        with open(path, "rb") as fh:
            raw = fh.read(rs.MAX_REPORT_BYTES + 1)
    except OSError as e:
        raise Fail(f"cannot read the report: {e}")
    if len(raw) > rs.MAX_REPORT_BYTES:
        raise Fail("the report is larger than 1 MiB")
    try:
        verdict, marker = rs.parse_report(raw.decode("utf-8", "replace"))
    except rs.ReviewError as e:
        raise Fail(str(e))
    if marker is not None and marker != head:
        raise Fail(f"the report was written for {marker[:10]}, but HEAD is {head[:10]}; "
                   f"review this commit and record that report")
    paths = rc.dirty_paths(root)
    if paths:
        return rc.emit({"head": head, "status": "dirty", "dirty": paths[:20],
                        "error": "uncommitted or untracked files present; commit, "
                                 "gitignore or remove them first"}, 3)
    base = make_base(load_gate(), root)()
    fp = rs.fingerprint(root, base, timeout=60.0)
    rec = {"version": rs.VERSION, "head": head, "tree": tree, "base": base, "fingerprint": fp,
           "verdict": verdict, "passing": verdict == "ready", "reviewer": reviewer,
           "report_sha256": rs.sha256(raw), "marker": "present" if marker else "absent",
           "ts": rs.now_ts()}
    try:
        rs.write_record(git_dir, rec, raw)
    except OSError as e:
        raise Fail(f"cannot write the review record: {e}")
    obj = {"status": "recorded", "head": head, "tree": tree, "verdict": verdict,
           "passing": rec["passing"], "reviewer": reviewer, "base": base, "fingerprint": fp,
           "marker": rec["marker"], "stamp": rs.record_path(git_dir, head),
           "report": rs.report_path(git_dir, head)}
    return rc.emit(obj, 0 if rec["passing"] else 1)


def main(argv):
    try:
        opts = parse_args(argv)
        return check(opts) if opts["check"] else record(opts)
    except Fail as e:
        return rc.emit({"status": "error", "error": str(e)}, 2)
    except Exception as e:  # always one JSON object
        return rc.emit({"status": "error", "error": f"unexpected failure: {type(e).__name__}: {e}"}, 2)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
