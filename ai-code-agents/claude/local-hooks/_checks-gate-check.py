#!/usr/bin/env python3
"""Helper for checks-gate.sh: when a `git push` or `gh pr create` is about to
run, check that the HEAD commit has a valid check stamp (written by
run-checks.sh, read through _checks_stamp.py). Read-only: never runs checks
and never changes a repository. Prints one JSON object (warn or deny) or
nothing; any problem prints nothing (allow).

Imports helpers from _git-guard-check.py (git lookups, stamp_info, push parsing)
and _public-text-check.py (find_hits, to locate gh commands); if either fails
to import, the gate is disabled (fail open). `git push --all` is judged as the
current HEAD only (git-guard already denies --all).

Unknown directory: when a push or `gh pr create` that would be judged runs in a
directory the gate cannot establish (cd/pushd/-C to a path with a variable or
substitution, any --git-dir/--work-tree/GIT_DIR=/GIT_WORK_TREE= on a push, `cd -`,
popd, or a `bash -c`/`sh -c`/`eval` body that cannot be followed) it does not stay
silent: deny/warn, saying it could not tell which repository the command runs
in. Text-only exemptions (dry run, delete including `:ref`, tags-only) still
apply. A variable is resolved only from a standalone, plain-literal assignment
that is certain to have run (see certain_env); anything doubtful is unknown.
The walker (variables, `bash -c`/`eval` bodies, explicit git directories) is
the shared library _cmd_dirs.py, used in its normal mode (wrapper prefixes such as
`timeout`, `sudo`, `nice`, `env` are followed, and a substitution glued to a word
keeps the word whole and unknown); a `mktemp -d` directory counts as unknown here.
A walker error (including its cost budget) on a line holding a push or `gh pr create`
counts as an unknown directory, never a silent allow.
A line with more than about 300 git/gh/cd/shell words is not walked: a push or
`gh pr create` anywhere on it counts as an unknown directory, otherwise it is
silent. Known limits: a line the walker cannot parse is judged as text (a push in it is an unknown directory); a `cd` to a
missing directory or after `false &&` is followed as if it ran (as on main);
`bash -c`/`eval` nesting deeper than 3, and git aliases are not followed; word splitting under a changed IFS is not modelled.

Review (REVIEW_MODE=off|warn|deny in the config; absent means off, an unrecognised value
acts as warn): the HEAD commit also needs a recorded, passing code review, read from
<git dir>/claude-reviews/ through _review_stamp.py (written by record-review.sh). Docs-only
branches and an empty branch diff with a known base are exempt, and it applies to repos with
no checks. The review part has its own mode: a part that is missing and in deny denies, with
every reason in one message; the unknown-directory message denies when either mode is deny.

Env: CMD, CWD, GATE_HOME, CLAUDE_CHECKS_GATE_CONF, CHECKS_GATE_TODAY.
"""
import datetime
import importlib.util
import json
import os
import posixpath
import re
import subprocess
import sys
import time

sys.dont_write_bytecode = True
_here = os.path.dirname(os.path.abspath(__file__))


def load(name, fn):
    spec = importlib.util.spec_from_file_location(name, os.path.join(_here, fn))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sys.path.insert(0, _here)
import _cmd_dirs as cd  # noqa: E402  shared directory walker (an import failure disables the gate)
import _gh_repo as ghr  # noqa: E402  repository a branch's PRs belong to (same failure rule)
try:
    import _review_stamp as rs  # noqa: E402  review records; only used when REVIEW_MODE is on
except Exception:
    rs = None  # no review part (fail open); the check part is unaffected
gg = load("_git_guard_check", "_git-guard-check.py")   # git(), stamp_info(), push_parts(), default_branch()
scan = gg.scan
pt = load("_public_text_check", "_public-text-check.py")  # find_hits() locates gh commands

# Same pattern as behavior-doc-reminder.sh.
DOC_PATTERN = re.compile(r"\.md$|^docs/|^reviews/|(^|/)README|(^|/)CHANGELOG")


def parse_conf(path):
    """KEY=value lines, parsed as data (never executed). A byte that is not UTF-8 is
    replaced, so the readable lines still count."""
    out = {}
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, _, v = line.partition("=")
                v = re.sub(r"\s+#.*$", "", v.strip()).strip().strip("\"'")
                out[k.strip()] = v
    except OSError:
        pass
    return out


def deny_mode(conf):
    if conf.get("MODE", "warn").lower() == "deny":
        return True
    after = conf.get("DENY_AFTER", "")
    try:
        limit = datetime.date.fromisoformat(after)
    except ValueError:
        return False
    today = os.environ.get("CHECKS_GATE_TODAY", "")
    try:
        now = datetime.date.fromisoformat(today) if today else datetime.date.today()
    except ValueError:
        now = datetime.date.today()
    return now >= limit


REVIEW_MODES = ("off", "warn", "deny")


def review_mode(conf):
    """-> (mode, bad): REVIEW_MODE off|warn|deny (default off when absent, independent of
    MODE and DENY_AFTER). An unrecognised value is never read as off: it acts as warn and
    bad holds the value so the message can say so."""
    if "REVIEW_MODE" not in conf:
        return "off", None
    v = conf["REVIEW_MODE"].lower()
    if v in REVIEW_MODES:
        return v, None
    return "warn", conf["REVIEW_MODE"]


def branch_base(d, remote):
    """The commit the branch's changes are counted from: its merge base with the
    remote's default branch. The upstream is only the fallback when no default
    branch is known: after a push it equals HEAD, which would hide the branch's
    real changes. With no remote and no upstream there is no base (None)."""
    default = gg.default_branch(d, remote)
    if default:
        return gg.git(d, "merge-base", "HEAD", f"{remote}/{default}")
    up = gg.git(d, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
    if up:
        return gg.git(d, "merge-base", "HEAD", up)
    return None


def lazy_base(d, remote):
    """-> a function returning branch_base(d, remote), looked up on the first
    call only, so a judgement that never needs the base never pays for it."""
    cache = []

    def get():
        if not cache:
            cache.append(branch_base(d, remote))
        return cache[0]
    return get


def git_lossy(d, *a):
    """Like gg.git (same time budget, None on any failure) but decodes output
    leniently, so bytes that are not UTF-8 (a commit message, a file name) cannot
    make the query fail, and does not strip it."""
    left = gg.BUDGET - (time.monotonic() - gg._START)
    if left <= 0:
        return None
    try:
        r = subprocess.run(["git", "-C", d, *a], capture_output=True,
                           timeout=min(gg.PER_CALL, left))
    except Exception:
        return None
    return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else None


def branch_paths(d, base):
    """Paths changed on the branch since base (list), or None when base is
    unknown or the diff cannot be read. Names are unquoted and NUL-separated."""
    if not base:
        return None
    out = git_lossy(d, "-c", "core.quotePath=false", "diff", "--name-only", "-z", base, "HEAD")
    if not out:
        return None
    return [p for p in out.split("\0") if p]


def docs_only(d, get_base):
    """True when every path on the branch (since its base) is a doc. With no
    base the change is not treated as docs-only and a stamp is required."""
    paths = branch_paths(d, get_base())
    if not paths:
        return False
    return all(DOC_PATTERN.search(p) for p in paths)


CONTEXT_INDEX = "docs/context/INDEX.md"
CONTEXT_TRAILER = re.compile(r"^context-docs:[ \t]*\S", re.IGNORECASE | re.MULTILINE)
CONTEXT_SKIP = re.compile(r"^context-docs-skip:[ \t]*(\S+)[ \t]+\([ \t]*(\S[^\n]*?)[ \t]*\)[ \t]*$",
                          re.IGNORECASE | re.MULTILINE)
LINK_TARGET = re.compile(r"\]\(([^)\s]+)\)")


def index_rows(text):
    """Rows of the INDEX table that has a `Covers` column: a list of (covers entries,
    doc paths relative to the repo root), or None when no table has one. A Doc cell
    holds markdown links relative to docs/context/ (a bare path counts too)."""
    rows, cols, found = [], None, False
    for line in text.splitlines():
        if not line.lstrip().startswith("|"):
            cols = None
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        names = [c.lower() for c in cells]
        if "covers" in names and "doc" in names:
            cols, found = (names.index("covers"), names.index("doc")), True
            continue
        if cols is None or all(re.fullmatch(r":?-{2,}:?", c) or not c for c in cells):
            continue
        if max(cols) >= len(cells):
            continue
        covers = [e.strip().strip("`").strip() for e in cells[cols[0]].split(",")]
        covers = [e[2:] if e.startswith("./") else e for e in covers if e]
        targets = LINK_TARGET.findall(cells[cols[1]]) or [t.strip("`") for t in cells[cols[1]].split(",") if t.strip()]
        docs = [posixpath.normpath(posixpath.join("docs/context", t.split("#", 1)[0])) for t in targets if t.split("#", 1)[0]]
        if covers and docs:
            rows.append((covers, docs))
    return rows if found else None


def covers_match(entry, path):
    """An exact path, a directory prefix (`dir/` or `dir`), or a glob (`*` within a
    folder, `**` across folders)."""
    if re.search(r"[*?]", entry):
        rx, i = "", 0
        while i < len(entry):
            if entry.startswith("**/", i):
                rx += "(?:.*/)?"; i += 3
            elif entry.startswith("**", i):
                rx += ".*"; i += 2
            elif entry[i] == "*":
                rx += "[^/]*"; i += 1
            elif entry[i] == "?":
                rx += "[^/]"; i += 1
            else:
                rx += re.escape(entry[i]); i += 1
        return re.fullmatch(rx, path) is not None
    return path == entry or path.startswith(entry.rstrip("/") + "/")


def context_message(d, get_base):
    """Message when the repo keeps context docs (docs/context/INDEX.md in the HEAD
    tree) and the branch changes code without updating the docs that cover it; else
    None. With a `Covers` column in the INDEX table, every row covering a changed code
    file needs one of its Doc files changed on the branch (skips: a commit line
    `Context-Docs: none (reason)` for all, `Context-Docs-Skip: docs/context/x.md
    (reason)` for one doc). Without a Covers column: nothing under docs/context/
    changed and no `Context-Docs: <text>` line. Skipped (None) when the base, the
    paths or the commit messages cannot be read, or the branch is docs-only: a fault
    here never denies."""
    if gg.git(d, "cat-file", "-t", f"HEAD:{CONTEXT_INDEX}") != "blob":
        return None
    base = get_base()
    paths = branch_paths(d, base)
    if not paths:
        return None
    if all(DOC_PATTERN.search(p) for p in paths):
        return None
    index = git_lossy(d, "show", f"HEAD:{CONTEXT_INDEX}")
    rows = index_rows(index) if index else None
    coarse = rows is None
    if coarse and any(p.startswith("docs/context/") for p in paths):
        return None
    log = git_lossy(d, "log", "--format=%B", f"{base}..HEAD")
    if log is None or CONTEXT_TRAILER.search(log):
        return None
    if coarse:
        return ("checks-gate: this branch changes code but nothing under docs/context/. Update the "
                "relevant context doc, or add a commit whose message has a line "
                "`Context-Docs: none (reason)`. Either way that is a new commit, so run git-verify "
                "(run-checks.sh) again before pushing.")
    changed = set(paths)
    skipped = {posixpath.normpath(m.group(1)) for m in CONTEXT_SKIP.finditer(log)}
    code = [p for p in paths if not DOC_PATTERN.search(p)]
    missing = {}  # first Doc of the row -> (alternatives, matching files)
    for covers, docs in rows:
        hit = [p for p in code if any(covers_match(e, p) for e in covers)]
        if not hit or changed.intersection(docs) or skipped.intersection(docs):
            continue
        files = missing.setdefault(docs[0], (docs, []))[1]
        files.extend(p for p in hit if p not in files)
    if not missing:
        return None
    lines = []
    for doc, (docs, files) in missing.items():
        label = doc if len(docs) == 1 else " or ".join(docs)
        lines.append(f"{label} (covers {', '.join(files)})")
    first = next(iter(missing))
    return ("checks-gate: this branch changes code whose context doc was not updated: "
            + "; ".join(lines) + ". Update each doc, or skip one with a commit line "
            f"`Context-Docs-Skip: {first} (reason)`, or all with `Context-Docs: none (reason)`. "
            "A reason is required. Either way that is a new commit, so run git-verify "
            "(run-checks.sh) again before pushing.")


def stamp_message(d, get_base, info):
    """-> message or None: the check-record requirement for the HEAD of d."""
    short = info["head"][:10]
    if info["detected"] is None:
        # Checks are configured but broken: not the same as "no checks".
        if docs_only(d, get_base):
            return None
        return (f"checks-gate: the check configuration could not be read ({info['detect_error']}), "
                f"so there is no passing check record for {short}. Run git-verify "
                f"(run-checks.sh) to see the details.")
    if not info["detected"] or info["valid"]:
        return None  # no checks in this repo, or a valid stamp
    if docs_only(d, get_base):
        return None
    return (f"checks-gate: there is no passing check record for {short}. Run git-verify "
            f"(run-checks.sh) on this commit, then retry. Detected checks: "
            f"{'; '.join(info['detected'])}.")


def branch_changed(d, base):
    """Paths changed on the branch since base: a list ([] when the diff is empty), or None when
    base is unknown or the diff cannot be read."""
    if not base:
        return None
    out = git_lossy(d, "-c", "core.quotePath=false", "diff", "--name-only", "-z", base, "HEAD")
    if out is None:
        return None
    return [p for p in out.split("\0") if p]


def review_fault(why):
    """The review part could not run. Never a silent allow: a visible message (a denial in
    REVIEW_MODE=deny) that names the fault and the way out."""
    return (f"checks-gate: the review check could not run ({why}), so no review could be "
            f"confirmed. Repair the hooks install, or set REVIEW_MODE=off in checks-gate.conf "
            f"to turn the review requirement off.")


def review_message(d, get_base, info, bad_value=None):
    """-> message or None: the recorded-review requirement for the HEAD of d. Exempt: a
    docs-only branch and an empty branch diff with a known base. A fault reading the
    repository or the records is never a denial of its own (no message)."""
    if rs is None:
        return review_fault("_review_stamp.py could not be loaded")
    gd = gg.git(d, "rev-parse", "--absolute-git-dir")
    if not gd:
        return None
    paths = branch_changed(d, get_base())
    if paths is not None and (not paths or all(DOC_PATTERN.search(p) for p in paths)):
        return None
    head, tree = info["head"], info["tree"]
    ev = rs.evaluate(gd, d, head, tree, get_base)
    if ev["valid"]:
        return None
    short = head[:10]
    if ev["reason"] == "stale" and ev.get("fp_failed"):
        return (f"checks-gate: the diff fingerprint of this branch could not be computed (timeout or "
                f"git error), so an earlier review could not be matched to {short}. Re-record the "
                f"review on this exact commit with ~/.claude/local-hooks/record-review.sh --dir "
                f"<repo> --report <file> --reviewer <name>, then retry."
                + (f" REVIEW_MODE={bad_value} is not off, warn or deny, so it is treated as warn." if bad_value is not None else ""))
    why = {"none": f"there is no recorded review of {short}",
           "stale": f"the recorded review does not cover {short}: the branch changed since it was reviewed",
           "not_passing": f"the latest review of this code is not passing ({rs.VERDICTS.get(ev['verdict'], 'not passing')})"}[ev["reason"]]
    msg = (f"checks-gate: {why}. Have a separate reviewer (never the session that wrote or pushes "
           f"this) run the pr-review skill in local mode, save its report to a file outside the "
           f"repository, then run ~/.claude/local-hooks/record-review.sh --dir <repo> --report "
           f"<file> --reviewer <name> and retry. A review still counts after an amended message, "
           f"or after a merge or rebase of main when main changed none of the files this branch changed.")
    if bad_value is not None:
        msg += (f" REVIEW_MODE={bad_value} is not off, warn or deny, so it is treated as warn.")
    return msg


def join_messages(parts):
    """One message from several; the checks-gate prefix stays on the first only."""
    return " ".join(m.replace("checks-gate: ", "", 1) if i else m for i, m in enumerate(parts))


def judge(d, remote, review=None):
    """-> (check message or None, review message or None) for the HEAD of directory d: the
    check-record requirement and the context-docs rule (both reasons in one message), and,
    when review is (mode, bad value), the recorded-review requirement."""
    info = gg.stamp_info(d)
    if not info:
        return None, None  # repository or HEAD unreadable
    get_base = lazy_base(d, remote)  # looked up on first need, once: paths, docs-only test and log share it
    parts = [m for m in (stamp_message(d, get_base, info), context_message(d, get_base)) if m]
    check_msg = join_messages(parts) if parts else None
    review_msg = None
    if review:
        try:
            review_msg = review_message(d, get_base, info, review[1])
        except Exception as e:
            review_msg = review_fault(f"{type(e).__name__}: {e}")
    return check_msg, review_msg


def push_target(d, c):
    """(dir, remote) when push command c (args after `push`) run in d needs a
    stamp, else None. Applies the text-only and the repository exemptions."""
    longs, shorts, remote, refspecs = gg.push_parts(c)
    if text_exempt(longs, shorts, refspecs):
        return None
    cur = gg.git(d, "symbolic-ref", "--short", "-q", "HEAD")
    if refspecs:
        for r in refspecs:
            src = r.split(":", 1)[0].lstrip("+")
            if src not in ("HEAD", cur, "refs/heads/" + (cur or "")) or not src:
                return None
    if remote is None:
        remote = (gg.git(d, "config", f"branch.{cur}.remote") if cur else None) or "origin"
    return d, remote


def text_exempt(longs, shorts, refspecs):
    """Exemptions that can be read from the command text alone."""
    return (gg.is_dry(longs, shorts) or "d" in shorts
            or gg.has_long("push", longs, "--delete")
            or (bool(refspecs) and all(r.startswith(":") for r in refspecs))
            or (gg.has_long("push", longs, "--tags") and not refspecs))


# gh pr create flags that take a value (long names, then the short ones); every
# other flag is a switch. A flag outside these two sets makes the command
# unparsable, which is treated as the current repository.
PR_VALUE_LONG = {"--assignee", "--base", "--body", "--body-file", "--head", "--label", "--milestone",
                 "--project", "--reviewer", "--template", "--title", "--recover"}
PR_SWITCH_LONG = {"--draft", "--dry-run", "--fill", "--fill-first", "--fill-verbose",
                  "--no-maintainer-edit", "--web", "--help"}
PR_VALUE_SHORT = set("abBFHlmprtT")
PR_SWITCH_SHORT = set("dfwh")
LITERAL_REPO = re.compile(r"[A-Za-z0-9._/:@+-]+")


def pr_repo_values(args):
    """The values of every --repo / -R in gh pr create args (list), or None when
    the flags cannot be read with certainty. Values of other flags are skipped,
    so `--title "-R x/y"` is not a repo flag."""
    a = args[2:]
    out, i = [], 0
    while i < len(a):
        t = a[i]
        i += 1
        if t == "--" or not t.startswith("-") or t == "-":
            return None
        if t.startswith("--"):
            name, eq, val = t.partition("=")
            if name == "--repo":
                if not eq:
                    if i >= len(a):
                        return None
                    val, i = a[i], i + 1
                out.append(val)
            elif name in PR_VALUE_LONG:
                if not eq:
                    if i >= len(a):
                        return None
                    i += 1
            elif name in PR_SWITCH_LONG:
                pass
            else:
                return None
            continue
        j = 1
        while j < len(t):
            c = t[j]
            if c == "R" or c in PR_VALUE_SHORT:
                rest = t[j + 1:]
                if rest.startswith("="):
                    rest = rest[1:]
                elif not rest:
                    if i >= len(a):
                        return None
                    rest, i = a[i], i + 1
                if c == "R":
                    out.append(rest)
                break
            if c not in PR_SWITCH_SHORT:
                return None
            j += 1
    return out


def pr_repo_flag(args, d=None):
    """True (the stamp does not apply) ONLY when the gate knows directory d,
    resolves that checkout's push remote to OWNER/REPO, and the command has
    exactly one --repo / -R whose value is a literal that normalises to a
    different OWNER/REPO. Every other case (no flag, a variable or
    substitution, an unresolvable push remote, an unknown directory, an
    unparsable command or value, duplicate flags) is the current repository."""
    vals = pr_repo_values(args)
    if not vals or len(vals) != 1:
        return False
    v = vals[0]
    if not d or not os.path.isdir(d) or not LITERAL_REPO.fullmatch(v):
        return False
    res, _err = ghr.resolve(d)
    if not res:
        return False
    own, other = ghr.norm(res["repo"]), ghr.norm(v)
    return bool(own and other and own != other)


def targets(cmd, cwd):
    """[(dir, remote)] for each git push / gh pr create that needs a stamp."""
    out = []
    for c in scan.commands(cmd, cwd):
        if c["sub"] != "push" or not c["dir"] or not os.path.isdir(c["dir"]):
            continue
        t = push_target(c["dir"], c)
        if t:
            out.append(t)
    try:
        toks = scan.bwc.tokenize(scan.bwc.strip_heredocs(cmd))
        hits = pt.find_hits(toks, cwd, scan)
    except Exception:
        hits = []
    for kind, d, args in hits:
        if kind != "gh" or args[:2] != ["pr", "create"] or pr_repo_flag(args, d):
            continue
        if d and os.path.isdir(d):
            out.append((d, "origin"))
    return out


# --- directory resolution for the cases targets() cannot follow -------------
# The walker lives in _cmd_dirs.py (shared with git-guard and worktree-gate);
# normal mode: wrapper prefixes and substitutions glued to a word are followed.

WORDS_RE = re.compile(r"\b(?:git|gh|cd|pushd|popd|eval|bash|sh|zsh|dash|ksh)\b")
BODY_RE = cd.Segmented((r"\bgit\b", r"\bpush\b", None), (r"\bgh\s+pr\s+create\b", None, None))


class CannotAnalyse(str):
    """A `why` marking that the command could not be analysed (a walker or analysis error, or
    a line over the walker's budget), as opposed to a directory that is not written literally."""


def _error_result(cmd, why):
    """The unknown-directory result for a push or `gh pr create` on a line that could not be
    analysed; [] (nothing to judge) when the line holds neither."""
    m = BODY_RE.search(cmd)
    kind = ("pr" if m.group(0).startswith("gh") else "push") if m else None
    if not kind:   # spellings the text search misses: `git -C 'a;b' push`, `gh -R o/r pr create`
        for e in cd.cheap_gates(cmd):
            if e["kind"] == "git" and e["sub"] == "push":
                kind = "push"
            elif e["kind"] == "gh" and "pr" in e["args"] and "create" in e["args"]:
                kind = "pr"
            if kind:
                break
    return [(kind, None, None, CannotAnalyse(why))] if kind else []


def analyze(cmd, cwd):
    """Walk a command line (_cmd_dirs.walk), following literal and
    simply-assigned directories and `bash -c` / `eval` bodies. Returns
    [(kind, dir, push command or None, why)] for each git push ("push") and
    gh pr create ("pr"); dir is None, with why, when it cannot be established
    (a temporary directory counts as unknown here). A text-only exemption (dry
    run, delete, tags-only) is already applied."""
    try:
        return _analyze(cmd, cwd)
    except cd.Budget:
        return _error_result(cmd, "a line with too many commands to analyse")
    except Exception:
        # Any other walker or analysis error: never a silent allow.
        return _error_result(cmd, "an error while analysing the command")


def _analyze(cmd, cwd):
    out = []
    for c in cd.walk(cmd, cwd, home=scan.HOME):
        if c["kind"] == "body":
            m = BODY_RE.search(c["text"])
            if m:
                out.append(("pr" if m.group(0).startswith("gh") else "push", None, None, c["why"]))
        elif c["kind"] == "gh":
            if c["args"][:2] == ["pr", "create"] and not pr_repo_flag(c["args"], c["dir"]):
                out.append(("pr", c["dir"], None, c["why"]))
        elif c["sub"] == "push":
            _state, d, w = cd.effective(c)
            p = {"args": c["args"]}
            longs, shorts, _remote, refspecs = gg.push_parts(p)
            if text_exempt(longs, shorts, refspecs):
                continue
            out.append(("push", d, p, w))
    return out


def unknown_message(kind, why, review_on=False):
    what = "git push" if kind == "push" else "gh pr create"
    msg = _unknown_message(kind, why, what)
    if review_on:
        msg = msg.replace("check record", "check record and review record")
    return msg


def _unknown_message(kind, why, what):
    if isinstance(why, CannotAnalyse):
        return (f"checks-gate: could not analyse this command, so the repository for this {what} "
                f"and its check record cannot be found ({why}). Simplify the command or split it "
                f"into separate calls, with the directory written literally, for example "
                f"`git -C /absolute/path push ...`.")
    return (f"checks-gate: could not tell which repository this {what} runs in ({why}), so the "
            f"check record for the commit cannot be found. Write the directory literally, for "
            f"example `git -C /absolute/path push ...` or `cd /absolute/path && git push ...`. "
            f"Exemptions that need the repository (no checks configured, documentation-only "
            f"change, pushing another branch's ref) cannot be applied here.")


def resolved_targets(cmd, cwd):
    """-> ([(dir, remote)] newly found known directories, [(kind, why)] unknown)."""
    known, unknown = [], []
    for kind, d, c, why in analyze(cmd, cwd):
        if d is None:
            unknown.append((kind, why or "a directory that is not written literally"))
        elif not os.path.isdir(d):
            continue
        elif kind == "pr":
            known.append((d, "origin"))
        elif c is not None:
            t = push_target(d, c)
            if t:
                known.append(t)
    return known, unknown


def read_input():
    """(command, cwd). With CMD_STDIN=1 the shell gate sends `cwd NUL command` on stdin: the
    system limits the length of one environment string. Otherwise the CMD and CWD variables."""
    if os.environ.get("CMD_STDIN") == "1":
        cwd, _nul, cmd = os.fsdecode(sys.stdin.buffer.read()).partition("\0")
        return cmd, cwd
    return os.environ.get("CMD", ""), os.environ.get("CWD", "")


def arm_deadline(concerns, answer):
    """_deadline.arm, when that module is there."""
    try:
        import importlib.util
        sys.dont_write_bytecode = True   # nothing is left next to the hooks
        spec = importlib.util.spec_from_file_location(
            "_deadline", os.path.join(os.path.dirname(os.path.abspath(__file__)), "_deadline.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    except Exception:
        return
    mod.arm(concerns, mod.deny_json(answer[0]) if isinstance(answer, tuple) else answer)


def main():
    cmd, cwd = read_input()
    arm_deadline(lambda: "push" in cmd or "create" in cmd, ("checks-gate",))
    scan.HOME = os.environ.get("GATE_HOME", "")
    seen, unknown = set(), []
    if len(WORDS_RE.findall(cmd)) > cd.MAX_CMDS:
        # Too many commands to analyse (the walker is quadratic): a push or a
        # pull-request creation on the line counts as an unknown directory.
        unknown = [(k, w) for k, _d, _c, w in _error_result(cmd, "a line with too many commands to analyse")]
        if not unknown:
            return
        jobs = []
    else:
        try:
            jobs = targets(cmd, cwd)
            known, unknown = resolved_targets(cmd, cwd)
            if not cwd:   # no directory at all: only a line that could not be analysed counts
                known, unknown = [], [u for u in unknown if isinstance(u[1], CannotAnalyse)]
            jobs += known
        except Exception:
            # An error while finding the pushes: a push on the line is an unknown directory.
            jobs = []
            unknown = [(k, w) for k, _d, _c, w in _error_result(cmd, "an error while analysing the command")]
    conf = parse_conf(os.environ.get("CLAUDE_CHECKS_GATE_CONF")
                      or os.path.join(os.environ.get("GATE_HOME", ""), ".claude", "checks-gate.conf"))
    rmode, rbad = review_mode(conf)
    review = (rmode, rbad) if rmode != "off" else None
    check_msg = review_msg = None
    for d, remote in jobs:
        if (d, remote) in seen:
            continue
        seen.add((d, remote))
        check_msg, review_msg = judge(d, remote, review)
        if check_msg or review_msg:
            break
    check_deny = deny_mode(conf)
    if check_msg or review_msg:
        msg = join_messages([m for m in (check_msg, review_msg) if m])
        # Each part has its own mode; either part in deny denies, with every reason in the message.
        deny = bool((check_msg and check_deny) or (review_msg and rmode == "deny"))
    elif unknown:
        msg = unknown_message(*unknown[0], review_on=review is not None)
        deny = check_deny or rmode == "deny"
    else:
        return
    if deny:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": msg + " Escape hatch: CLAUDE_CHECKS_GATE=off.",
        }}))
    else:
        print(json.dumps({"systemMessage": msg, "hookSpecificOutput": {
            "hookEventName": "PreToolUse", "additionalContext": msg}}))


if __name__ == "__main__":
    try:
        main()
    except Exception as ex:
        sys.exit(f"checks-gate: {type(ex).__name__}")   # the shell gate denies a push when this fails
