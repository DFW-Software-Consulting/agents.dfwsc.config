#!/usr/bin/env python3
"""Shared definition of the review record: what record-review.sh writes and what
checks-gate.sh (REVIEW_MODE) and `record-review.sh --check` read. Standard library only.

Record: <git_dir>/claude-reviews/<full head sha>.json plus a copy of the report in
<head>.report.md beside it, where git_dir is the worktree's own git dir, so the
record lives inside .git and is never committed. The check stamps in
claude-checks/ are a separate thing (see _checks_stamp.py) and are not touched.

A record is read as valid evidence only when its fields are well formed, the
stored report copy still has the recorded sha256 and still yields the recorded
verdict, and its head matches its file name.

A review of HEAD is valid when the newest record that covers this content is a
passing one. A record covers the content when its head and tree equal HEAD's, or
when its patch fingerprint equals the fingerprint of the branch diff now. The
fingerprint is the sha256 of `git diff --binary --full-index base HEAD` with a
fixed set of options (see fingerprint()); it is byte-exact, so it does not ignore
whitespace, file modes, binary content, hunk line numbers or blob ids. With no
known base only the exact head and tree can match.
"""
import datetime
import hashlib
import json
import os
import re
import subprocess
import tempfile
import threading

VERSION = 1
FP_TAG = b"review-fingerprint-v1\n"
MAX_REPORT_BYTES = 1024 * 1024

# verdict key -> the words the pr-review skill uses
VERDICTS = {
    "ready": "Ready to merge",
    "conditional": "Merge after addressing must-fix items",
    "rework": "Needs rework",
}
_BY_TEXT = {v.casefold(): k for k, v in VERDICTS.items()}
_VERDICT_LINE = re.compile(r"^[\s>*_\-#]*verdict\**\s*:\s*(.*)$", re.IGNORECASE)
_MARKER_START = re.compile(r"^\s*<!--\s*reviewed-head\b", re.IGNORECASE)
_MARKER = re.compile(r"^\s*<!-- reviewed-head: ([0-9a-f]{40}) -->\s*$")
_SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_HEX64 = re.compile(r"[0-9a-f]{64}")


class ReviewError(Exception):
    """The report cannot be recorded (no or ambiguous verdict, bad marker, ...)."""


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def _fenced_free_lines(text):
    """The lines of text outside ``` / ~~~ code fences."""
    fence = None
    for line in text.replace("\r\n", "\n").split("\n"):
        s = line.lstrip()
        if fence is None and (s.startswith("```") or s.startswith("~~~")):
            fence = s[:3]
            continue
        if fence is not None:
            if s.startswith(fence):
                fence = None
            continue
        yield line


def verdict_key(value):
    """'**✅ Ready to merge**' -> 'ready'; None when it is none of the three."""
    v = re.sub(r"[*_`]", "", value)
    v = re.sub(r"^[^0-9A-Za-z]+", "", v)
    v = re.sub(r"[\s.]+$", "", v)
    return _BY_TEXT.get(v.casefold())


def parse_report(text):
    """-> (verdict key, reviewed-head marker or None). Raises ReviewError when
    there is no verdict, more than one different verdict, a malformed marker or
    more than one different marker. Code fences are skipped."""
    verdicts, markers = set(), set()
    for line in _fenced_free_lines(text):
        m = _VERDICT_LINE.match(line)
        if m:
            k = verdict_key(m.group(1))
            if not k:
                raise ReviewError("the report has a Verdict line that is not one of the three "
                                  "verdicts (Ready to merge, Merge after addressing must-fix "
                                  "items, Needs rework): " + m.group(1).strip()[:80])
            verdicts.add(k)
        if _MARKER_START.match(line):
            mm = _MARKER.match(line)
            if not mm:
                raise ReviewError("the report has a malformed reviewed-head marker line")
            markers.add(mm.group(1))
    if not verdicts:
        raise ReviewError("the report has no verdict line (Ready to merge, "
                          "Merge after addressing must-fix items or Needs rework)")
    if len(verdicts) > 1:
        raise ReviewError("the report has more than one different verdict line")
    if len(markers) > 1:
        raise ReviewError("the report has more than one different reviewed-head marker")
    return verdicts.pop(), (markers.pop() if markers else None)


def _git_env():
    env = dict(os.environ)
    for k in ("GIT_DIFF_OPTS", "GIT_EXTERNAL_DIFF", "GIT_PAGER", "PAGER"):
        env.pop(k, None)
    return env


def fingerprint(d, base, timeout=5.0):
    """sha256 over a fixed-option `git diff base HEAD`, or None when there is no
    base, the diff is empty, git fails or the time runs out. The options pin
    everything that could change the bytes between runs and machines: no
    renames, no external diff or text conversion, full blob ids, binary patches,
    fixed prefixes, context and algorithm. Nothing is ignored: whitespace, file
    mode, binary content, the `index` lines and every hunk header number are
    part of it, so lines shifted by a merge of main change the fingerprint."""
    if not base:
        return None
    cmd = ["git", "-C", d, "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv",
           "--no-color", "--binary", "--full-index", "--no-renames", "--src-prefix=a/",
           "--dst-prefix=b/", "-U3", "--inter-hunk-context=0", "--diff-algorithm=myers",
           "--indent-heuristic", "--ignore-submodules=none", base, "HEAD", "--"]
    try:
        p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, env=_git_env())
    except OSError:
        return None
    timer = threading.Timer(timeout, p.kill)
    timer.start()
    try:
        h = hashlib.sha256(FP_TAG)
        n = 0
        while True:
            chunk = p.stdout.read(65536)
            if not chunk:
                break
            n += len(chunk)
            h.update(chunk)
        code = p.wait()
    finally:
        timer.cancel()
        try:
            p.stdout.close()
        except OSError:
            pass
        if p.poll() is None:
            p.kill()
            p.wait()
    if code != 0 or n == 0:
        return None
    return h.hexdigest()


def review_dir(git_dir):
    return os.path.join(git_dir, "claude-reviews")


def record_path(git_dir, head):
    return os.path.join(review_dir(git_dir), f"{head}.json")


def report_path(git_dir, head):
    return os.path.join(review_dir(git_dir), f"{head}.report.md")


def _read_regular(path, limit):
    """Bytes of a regular file that is not a symlink, else None."""
    try:
        st = os.lstat(path)
        if not os.path.isfile(path) or os.path.islink(path) or st.st_size > limit:
            return None
        with open(path, "rb") as fh:
            return fh.read(limit + 1)
    except OSError:
        return None


def _is_sha(v):
    return isinstance(v, str) and _SHA.fullmatch(v) is not None


def _is_hex64(v):
    return isinstance(v, str) and _HEX64.fullmatch(v) is not None


def _shape_ok(rec, head):
    """True when every field the code later uses has the right type and value. The one
    place that decides what a parsed record must look like."""
    if not isinstance(rec, dict) or rec.get("head") != head:
        return False
    version = rec.get("version")
    if type(version) is not int or version != VERSION:
        return False
    verdict = rec.get("verdict")
    if not isinstance(verdict, str) or verdict not in VERDICTS:
        return False
    if rec.get("passing") is not (verdict == "ready"):
        return False
    if "base" not in rec or "fingerprint" not in rec:
        return False
    if not _is_sha(rec.get("tree")):
        return False
    if rec["base"] is not None and not _is_sha(rec["base"]):
        return False
    if rec["fingerprint"] is not None and not _is_hex64(rec["fingerprint"]):
        return False
    ts = rec.get("ts")
    return isinstance(ts, str) and bool(ts) and _is_hex64(rec.get("report_sha256"))


def read_record(git_dir, head):
    """The validated record for head, or None for a missing, corrupt, edited or
    otherwise unusable one. Any exception while reading one record (an odd type, too
    deep a nesting) makes that record not a record; it never reaches the other records."""
    try:
        raw = _read_regular(record_path(git_dir, head), 65536)
        if raw is None:
            return None
        rec = json.loads(raw.decode("utf-8"))
        if not _shape_ok(rec, head):
            return None
        report = _read_regular(report_path(git_dir, head), MAX_REPORT_BYTES)
        if report is None or sha256(report) != rec["report_sha256"]:
            return None
        key, _marker = parse_report(report.decode("utf-8", "replace"))
        return rec if key == rec["verdict"] else None
    except Exception:
        return None


def load_records(git_dir):
    out = []
    try:
        names = os.listdir(review_dir(git_dir))
    except OSError:
        return out
    for n in sorted(names):
        m = re.fullmatch(r"([0-9a-f]{40}(?:[0-9a-f]{24})?)\.json", n)
        if not m:
            continue
        rec = read_record(git_dir, m.group(1))
        if rec:
            out.append(rec)
    return out


def evaluate(git_dir, d, head, tree, get_base, fp_timeout=5.0):
    """Is there a valid, passing review for the HEAD of directory d?
    -> {"valid": bool, "reason": "valid"|"none"|"stale"|"not_passing", "by": "head"|"fingerprint"|None,
        "verdict": key or None, "record": head of the deciding record or None}.
    get_base() returns the branch base (or None); it is called only when a
    record that could still win needs the fingerprint. Read-only."""
    recs = load_records(git_dir)
    if not recs:
        return {"valid": False, "reason": "none", "by": None, "verdict": None, "record": None}
    matching = [(r, "head") for r in recs if r["head"] == head and r["tree"] == tree]
    newest_exact = max((r["ts"] for r, _ in matching), default="")
    # A record for other content can only change the outcome when it is newer
    # than the newest exact one, so the diff is read only then.
    cands = [r for r in recs if not (r["head"] == head and r["tree"] == tree)
             and r.get("fingerprint") and r["ts"] > newest_exact]
    fp_failed = False
    if cands:
        base = get_base()
        fp = fingerprint(d, base, fp_timeout) if base else None
        if fp:
            matching += [(r, "fingerprint") for r in cands if r.get("fingerprint") == fp]
        elif base:
            fp_failed = True  # a base is known but the diff could not be fingerprinted
    if not matching:
        return {"valid": False, "reason": "stale", "by": None, "verdict": None, "record": None,
                "fp_failed": fp_failed}
    rec, by = max(matching, key=lambda x: (x[0]["ts"], x[0]["head"]))
    return {"valid": bool(rec["passing"]), "reason": "valid" if rec["passing"] else "not_passing",
            "by": by, "verdict": rec["verdict"], "record": rec["head"]}


def now_ts():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _atomic(path, data):
    d = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".review-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def write_record(git_dir, rec, report_bytes):
    """Report copy first, then the record (the record is what makes it count).
    Raises OSError; refuses a stamp directory that is a symlink."""
    d = review_dir(git_dir)
    if os.path.islink(d):
        raise OSError("claude-reviews in the git dir is a symlink; refusing to use it")
    os.makedirs(d, exist_ok=True)
    if os.path.islink(d):
        raise OSError("claude-reviews in the git dir is a symlink; refusing to use it")
    head = rec["head"]
    _atomic(report_path(git_dir, head), report_bytes)
    _atomic(record_path(git_dir, head), (json.dumps(rec, indent=2) + "\n").encode("utf-8"))
