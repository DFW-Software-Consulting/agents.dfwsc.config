#!/usr/bin/env python3
"""Helper for merge-gate.sh: judge a Bash command line, or a file tool call,
and print one line "<rule>\t<explanation>" for the first violation, or nothing.

  Bash   `gh pr merge` needs the flags the gate pins (see judge_merge) and the
         approval phrase `merge OWNER/REPO#N <sha7+>` typed by the person in the
         session transcript; `gh api` calls to merge endpoints and GraphQL merge
         mutations, `gh alias set|import`, an alias that merges, a script file
         holding merge text and merge text the gate cannot judge on the line are
         denied; plainly named shell writes to a transcript are denied.
  Edit/Write/NotebookEdit  a `*.jsonl` file under a `projects/` folder of a
         `.claude*` directory is denied (the transcript tripwire).

Commands come from the shared walker _cmd_dirs.py (the same one git-guard and
pr-gate use); there is no second command parser. Deny only; malformed input
prints nothing. Standard library only. Reads files, runs nothing.

A hook input with no `transcript_path` key (the omp bridge) may carry the
approvals in `host_approvals` instead (see load_host_approvals); with the key,
even blank, they are ignored.

A transcript line counts as an approval only when every structural field
says the person typed it (see load_approvals). These fields are undocumented
Claude Code internals: when they change, every merge is denied until this file
is updated.

Stdin (CMD_STDIN=1): see read_input; the hook input is read only to judge an approval.
Env: TOOL, CMD_STDIN, CMD, FILE_PATH, CWD, SESSION_ID, TRANSCRIPT, GATE_HOME (the home
directory; ~ and the gh config), plus the gh config variables GH_CONFIG_DIR and
XDG_CONFIG_HOME. Test seams, honoured only when MERGE_GATE_TEST=1:
MERGE_GATE_NOW (epoch seconds) and MERGE_GATE_TEST_FAULT=1 (raise).
"""
import json
import math
import os
import posixpath
import re
import shlex
import sys
import time
from datetime import datetime, timezone
from urllib.parse import unquote

sys.dont_write_bytecode = True
_here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _here)
import _cmd_dirs as cd  # noqa: E402  the shared walker

MERGE_TEXT = cd.BODY_GUARDS["merge"]
ALIAS_MERGE = re.compile(r"\bpr\W+merge\b")

PHRASE = re.compile(r"(?i:merge)\s+([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)#([0-9]+)\s+([0-9A-Fa-f]{7,40})\.?")
REPO_RE = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
SHA40 = re.compile(r"[0-9A-Fa-f]{40}")
APPROVAL_SECONDS = 24 * 3600
FUTURE_SLACK = 5 * 60
READ_LIMIT = 64 * 1024 * 1024
FILE_LIMIT = 1024 * 1024
HOST_MAX_ITEMS = 50
HOST_MAX_TEXT = 200
HOST_MAX_BYTES = 16 * 1024
HOW = ("The person can run the merge themselves with ! at the prompt, "
       "or type the approval phrase (a whole message) and let the agent retry.")

# ---------------------------------------------------------------- gh words
VALUE_LONG = {"--repo", "--subject", "--body", "--body-file", "--author-email", "--match-head-commit",
              "--method", "--field", "--raw-field", "--header", "--input", "--jq", "--template",
              "--hostname", "--cache", "--preview"}
VALUE_SHORT = set("RtbFAfXHqp")
BUILTINS = {"alias", "api", "attestation", "auth", "browse", "cache", "codespace", "completion",
            "config", "copilot", "extension", "gist", "gpg-key", "help", "issue", "label", "licenses",
            "org", "pr", "preview", "project", "release", "repo", "ruleset", "run", "search", "secret",
            "ssh-key", "status", "variable", "version", "workflow", "agent-task", "skill"}
MERGE_OK = {"--repo", "-R", "--subject", "-t", "--body", "-b", "--body-file", "-F", "--author-email", "-A",
            "--match-head-commit", "--merge", "-m", "--squash", "-s", "--rebase", "-r"}
FORBIDDEN = {"--admin": "--admin bypasses branch protection", "--auto": "--auto merges later, after the approval was given",
             "-d": "-d/--delete-branch deletes the branch", "--delete-branch": "-d/--delete-branch deletes the branch"}
METHODS = {"--merge": "merge", "-m": "merge", "--squash": "squash", "-s": "squash",
           "--rebase": "rebase", "-r": "rebase"}


def parse_gh(args):
    """(positionals, flags) of gh's words: flags is [(name, value or None)]. A flag
    that takes a value (the union of those `pr merge` and `api` use) consumes the
    next word; a cluster of short boolean flags is split; anything else is boolean."""
    pos, flags, i = [], [], 0
    while i < len(args):
        a = args[i]
        i += 1
        if a == "--":
            pos.extend(args[i:])
            break
        if a.startswith("--"):
            name, eq, val = a.partition("=")
            if name in VALUE_LONG:
                if not eq:
                    val = args[i] if i < len(args) else None
                    i += 1 if i < len(args) else 0
                flags.append((name, val))
            else:
                flags.append((name, val if eq else None))
        elif a.startswith("-") and len(a) > 1:
            j = 1
            while j < len(a):
                ch = a[j]
                if ch in VALUE_SHORT:
                    val = a[j + 1:] or (args[i] if i < len(args) else None)
                    if not a[j + 1:] and i < len(args):
                        i += 1
                    flags.append(("-" + ch, val))
                    break
                flags.append(("-" + ch, None))
                j += 1
        else:
            pos.append(a)
    return pos, flags


def dynamic(word):
    return bool(word) and ("$" in word or "`" in word)


# ---------------------------------------------------------------- transcript
def now():
    if os.environ.get("MERGE_GATE_TEST") == "1" and os.environ.get("MERGE_GATE_NOW"):
        return float(os.environ["MERGE_GATE_NOW"])
    return time.time()


def find_transcript(t, sid):
    """The session's own transcript file for the hook's transcript_path t."""
    if not t or not sid:
        return None
    if os.path.basename(t) == sid + ".jsonl":
        return t
    d = os.path.dirname(t)
    if os.path.basename(d) == "subagents":
        return os.path.join(os.path.dirname(os.path.dirname(d)), sid + ".jsonl")
    return os.path.join(d, sid + ".jsonl")


def parse_ts(s):
    try:
        dt = datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def typed_by_person(r, sid):
    """True when the record's structural fields say the person typed it as a turn."""
    msg = r.get("message")
    return (r.get("type") == "user" and r.get("isSidechain") is False and not r.get("isMeta")
            and r.get("origin") == {"kind": "human"} and r.get("promptSource") in ("typed", "queued")
            and r.get("sessionId") == sid and isinstance(msg, dict) and msg.get("role") == "user"
            and isinstance(msg.get("content"), str))


def load_approvals(path, sid):
    """(state, {(repo lower, pr): (ts, order, sha lower)}): state "ok", "missing" (no
    readable regular file) or "format" (no record has an origin field). For each pull
    request the newest qualifying phrase wins, whatever head it names."""
    try:
        if not os.path.isfile(path):
            return "missing", {}
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            if size > READ_LIMIT:
                f.seek(size - READ_LIMIT)
                f.readline()
            data = f.read()
    except OSError:
        return "missing", {}
    t_now, seen_origin, best = now(), False, {}
    for order, raw in enumerate(data.split(b"\n")):
        if b'"origin"' in raw:
            seen_origin = True
        if b'"promptSource"' not in raw or b"merge" not in raw.lower():
            continue
        try:
            r = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(r, dict) or not typed_by_person(r, sid):
            continue
        add_approval(best, r["message"]["content"], parse_ts(r.get("timestamp")), order, t_now)
    return ("ok" if seen_origin else "format"), best


def add_approval(best, text, ts, order, t_now):
    """Keep text in best when it is a whole approval phrase inside the time window and the newest for its pull request."""
    m = PHRASE.fullmatch(text.strip())
    if not m or ts is None or not (t_now - APPROVAL_SECONDS <= ts <= t_now + FUTURE_SLACK):
        return
    key = (f"{m.group(1)}/{m.group(2)}".lower(), int(m.group(3)))
    if key not in best or (ts, order) >= best[key][:2]:
        best[key] = (ts, order, m.group(4).lower())


class Obj(dict):
    """A JSON object that remembers which keys it repeated (the last one wins, as in jq)."""
    repeated = frozenset()


def pairs(items):
    o = Obj(items)
    if len(o) != len(items):
        seen = set()
        o.repeated = frozenset(k for k, _ in items if k in seen or seen.add(k))
    return o


_payload = []
RAW_PAYLOAD = ""   # the whole hook input, set by main()


def hook_payload():
    """The hook input, or None when it cannot be parsed."""
    if not _payload:
        try:
            p = json.loads(os.fsencode(RAW_PAYLOAD).decode("utf-8", "replace"), object_pairs_hook=pairs)
        except (ValueError, RecursionError):
            p = None
        _payload.append(p if isinstance(p, Obj) else None)
    return _payload[0]


def load_host_approvals(items):
    """best (as load_approvals) from the host's `host_approvals`, a list of {"text": str, "at": epoch ms};
    None when anything about it is malformed, repeated, too deep or too big."""
    try:
        size = len(json.dumps(items, ensure_ascii=False, separators=(",", ":")).encode("utf-8", "replace"))
        if not isinstance(items, list) or len(items) > HOST_MAX_ITEMS or size > HOST_MAX_BYTES:
            return None
        t_now, best = now(), {}
        for order, item in enumerate(items):
            if not (isinstance(item, Obj) and not item.repeated and set(item) == {"text", "at"}
                    and isinstance(item["text"], str) and len(item["text"]) <= HOST_MAX_TEXT
                    and type(item["at"]) in (int, float) and math.isfinite(item["at"])):
                return None
            add_approval(best, item["text"], item["at"] / 1000, order, t_now)
    except (ValueError, OverflowError, RecursionError):
        return None
    return best


def approval_hit(repo, pr, head):
    phrase = f"merge {repo}#{pr} {head[:7].lower()}"
    sid = os.environ.get("SESSION_ID", "")
    payload = hook_payload()
    if payload is None or payload.repeated & {"host_approvals", "transcript_path"}:
        return ("no-approval", f"the hook input cannot be parsed or repeats a key, so the approval cannot be checked. {HOW}")
    if "transcript_path" not in payload and "host_approvals" in payload:
        best = load_host_approvals(payload["host_approvals"])
        if best is None:
            return ("no-approval", f"the approval list in the hook input is malformed or too big, so the approval cannot be checked. {HOW}")
        state = "ok"
    else:
        path = find_transcript(os.environ.get("TRANSCRIPT", ""), sid)
        if path is None:
            return ("no-approval", "the hook input has no session id or transcript path, so the approval cannot be "
                    f"checked. {HOW}")
        state, best = load_approvals(path, sid)
    if state == "missing":
        return ("no-approval", f"the session transcript is missing or unreadable, so the approval cannot be checked. {HOW}")
    if state == "format":
        return ("no-approval", "the session transcript is in a format this gate does not recognise (no record has "
                f"an origin field), so the approval cannot be checked. {HOW}")
    got = best.get((repo.lower(), int(pr)))
    if got is None:
        return ("no-approval", f"no approval for {repo}#{pr} was typed in the last 24 hours. Ask the person to type "
                f"exactly: {phrase}  (or they can run the command with !).")
    if not head.lower().startswith(got[2]):
        return ("no-approval", f"the newest approval for {repo}#{pr} names head {got[2]}, but --match-head-commit is "
                f"{head[:12].lower()}. Ask the person to type exactly: {phrase}  (or run the command with !).")
    return None


# ---------------------------------------------------------------- gh pr merge
def judge_merge(pos, flags):
    names = [n for n, _ in flags]
    if "--help" in names or "-h" in names:
        return None
    if "--disable-auto" in names and not any(n in METHODS or n in FORBIDDEN for n in names) \
            and all(n in ("--disable-auto", "--repo", "-R") for n in names):
        return None  # only switches auto-merge off
    for n in names:
        if n in FORBIDDEN:
            return ("merge-flags", FORBIDDEN[n] + "; the gate never allows it.")
    for n in names:
        if n not in MERGE_OK:
            return ("merge-flags", f"the flag {n} is not one the merge gate allows (allowed: --repo, one of "
                    "--merge/--squash/--rebase, --match-head-commit, --subject, --body, --body-file, --author-email).")
    repos = [v for n, v in flags if n in ("--repo", "-R")]
    if len(repos) != 1 or not repos[0] or not REPO_RE.fullmatch(repos[0]):
        return ("merge-flags", "write --repo OWNER/REPO literally (exactly once).")
    prs = pos[2:]
    if len(prs) != 1 or not re.fullmatch(r"[0-9]+", prs[0]):  # isdigit() also takes other scripts' digits
        return ("merge-flags", "give exactly one literal numeric pull request number.")
    if sum(1 for n in names if n in METHODS) != 1:
        return ("merge-flags", "give exactly one of --merge, --squash or --rebase.")
    heads = [v for n, v in flags if n == "--match-head-commit"]
    if len(heads) != 1 or not heads[0] or not SHA40.fullmatch(heads[0]):
        return ("merge-flags", "give --match-head-commit with the full 40-hex head sha, written literally.")
    return approval_hit(repos[0], prs[0], heads[0])


# ---------------------------------------------------------------- gh api
def read_text(path):
    """Text of a regular file up to 1 MB, or None."""
    try:
        if not os.path.isfile(path) or os.path.getsize(path) > FILE_LIMIT:
            return None
        with open(path, "rb") as f:
            return f.read().decode("utf-8", "replace")
    except OSError:
        return None


def resolve(word, base):
    if not word or dynamic(word) or any(c in word for c in "*?[{"):
        return None
    home = os.environ.get("GATE_HOME") or os.path.expanduser("~")
    if word == "~" or word.startswith("~/"):
        word = home + word[1:]
    if word.startswith("~"):
        return None
    if not os.path.isabs(word):
        if not base:
            return None
        word = os.path.join(base, word)
    return os.path.realpath(word)


MERGE_ENDPOINT = ("merge-api", "this gh api call hits a merge endpoint; use gh pr merge with the approval phrase.")
VARIABLE_ENDPOINT = ("merge-api", "the endpoint of this gh api write holds a variable or substitution, so the gate cannot "
                     "judge it. Nothing in the text indicates a merge. Write the owner, repository and number literally, "
                     "for example gh api -X PATCH repos/OWNER/REPO/issues/comments/123 -F body=@file, which is accepted; "
                     'keep variables to quoted body field values, such as -f body="$TEXT".')


def field_flags(flags):
    return [(n, v) for n, v in flags if n in ("-f", "-F", "--field", "--raw-field")]


def graphql_hit(flags, base):
        for n, v in field_flags(flags):
            if not (v or "").startswith("query="):
                continue
            q = v[len("query="):]
            if q.startswith("@"):
                if q == "@-":
                    return ("merge-api", "a GraphQL query read from standard input cannot be judged; write it in a file.")
                text = read_text(resolve(q[1:], base) or "")
                if text is None:
                    return ("merge-api", "the GraphQL query file cannot be read (missing, unreadable, not a regular file "
                            "or over 1 MB), so it cannot be judged; write the query literally or in a readable file.")
            else:
                text = q
                if dynamic(q):
                    return ("merge-api", "the GraphQL query holds a $ or a backtick, so a variable could hide a merge in it; "
                            "put a query with GraphQL variables in a file and pass -F query=@file.")
            if MERGE_TEXT.search(text):
                return ("merge-api", "this GraphQL query can merge a pull request; use gh pr merge with the approval phrase.")
        for n, v in flags:
            if n == "--input":
                if v is None or v == "-":
                    return ("merge-api", "a GraphQL request body read from standard input cannot be judged; use a file.")
                text = read_text(resolve(v, base) or "")
                if text is None:
                    return ("merge-api", "the --input file cannot be read (missing, unreadable, not a regular file or "
                            "over 1 MB), so it cannot be judged.")
                if MERGE_TEXT.search(text):
                    return ("merge-api", "the --input file holds a merge mutation; use gh pr merge with the approval phrase.")
        return None


def judge_api(pos, flags, base):
    endpoint = pos[1].split("?")[0] if len(pos) > 1 else ""
    norm = endpoint.strip("/")
    if re.search(r"(^|/)repos/[^/]+/[^/]+/pulls/[^/]+/merge$", norm) or re.search(r"(^|/)repos/[^/]+/[^/]+/merges$", norm):
        return MERGE_ENDPOINT
    if norm == "graphql" or norm.endswith("/graphql"):
        return graphql_hit(flags, base)
    if dynamic(endpoint):
        method = next((v for n, v in flags if n in ("-X", "--method")), None)
        if (method and method.upper() != "GET") or (not method and field_flags(flags)):
            return VARIABLE_ENDPOINT
    return None


# ---------------------------------------------------------------- gh api, read as gh reads it
# The checks below only add denials to judge_api, so a reading that differs from parse_gh can never clear a command.
API_SHORT_BOOL = set("ih")
API_SHORT_VALUE = set("XFfHqtp")
API_LONG_BOOL = {"--include", "--paginate", "--silent", "--slurp", "--verbose", "--help"}
API_LONG_VALUE = {"--method", "--field", "--raw-field", "--header", "--input", "--jq", "--template", "--hostname",
                  "--cache", "--preview"}
MERGE_PATH = re.compile(r"(^|/)repos/[^/]+/[^/]+/(pulls/[^/]+/merge|merges)$", re.I)


def parse_api(args):
    """(positionals, flags, unknown) of a `gh api` call's words, following pflag: `-i=t` sets the boolean -i,
    `-iXPUT` and `-X=PUT` are -X PUT. unknown is a flag gh api does not have, so the words cannot be told apart."""
    pos, flags, i = [], [], 0
    while i < len(args):
        a = args[i]
        i += 1
        if a == "--":
            pos.extend(args[i:])
            break
        if a.startswith("--"):
            name, eq, val = a.partition("=")
            if name in API_LONG_BOOL:
                flags.append((name, val if eq else None))
                continue
            if name not in API_LONG_VALUE:
                return pos, flags, name
            if not eq:
                val = args[i] if i < len(args) else None
                i += 1
            flags.append((name, val))
        elif a.startswith("-") and len(a) > 1:
            rest = a[1:]
            while rest:
                ch, tail = rest[0], rest[1:]
                if ch not in API_SHORT_BOOL and ch not in API_SHORT_VALUE:
                    return pos, flags, "-" + ch
                if len(rest) > 2 and rest[1] == "=":
                    flags.append(("-" + ch, rest[2:]))
                    break
                if ch in API_SHORT_BOOL:
                    flags.append(("-" + ch, None))
                    rest = tail
                    continue
                val = tail
                if not val:
                    val = args[i] if i < len(args) else None
                    i += 1
                flags.append(("-" + ch, val))
                break
        else:
            pos.append(a)
    return pos, flags, None


def command_word(args):
    """The word gh takes as its command when flags come first (cobra skips a flag, and the next word after a
    two-character or long flag written without `=`)."""
    i = 0
    while i < len(args):
        a = args[i]
        i += 1
        if a == "--":
            break
        if a.startswith("-"):
            if "=" not in a and (a.startswith("--") or len(a) == 2):
                i += 1
        elif a:
            return a
    return None


def canonical(word):
    """The path a literal endpoint reaches: query and fragment cut, percent escapes decoded, `.`, `..` and // folded."""
    path = re.split(r"[?#]", word, maxsplit=1)[0]
    for _ in range(5):
        path = unquote(path)
    return posixpath.normpath("/" + path.lstrip("/")).strip("/")


def judge_api_strict(args, base):
    pos, flags, unknown = parse_api(args)
    if unknown:
        return ("merge-api", f"gh api has no flag {unknown} that the gate knows, so it cannot tell which word is the "
                "endpoint; write the call with gh api's documented flags.")
    words = list(pos)
    if "api" in words:
        words.remove("api")  # the command word; what is left is the endpoint
    if any(MERGE_PATH.search(w.split("?")[0].strip("/")) or MERGE_PATH.search(canonical(w)) for w in words):
        return MERGE_ENDPOINT
    if any(n in ("-H", "--header") and (v or "").split(":")[0].strip().lower() == "x-http-method-override"
           for n, v in flags):
        return ("merge-api", "an X-HTTP-Method-Override header changes the method the gate judged; use --method.")
    if not words:
        return None
    endpoint = words[0].split("?")[0]
    norm = endpoint.strip("/")
    if norm == "graphql" or norm.endswith("/graphql") or (not dynamic(endpoint) and canonical(endpoint) == "graphql"):
        hit = graphql_hit(flags, base)
        if hit:
            return hit
    if dynamic(endpoint):
        # gh uses the last --method; any non-GET one counts. Fields or --input alone make the call a POST.
        methods = [v for n, v in flags if n in ("-X", "--method")]
        body = field_flags(flags) or any(n == "--input" for n, _ in flags)
        if any((v or "").upper() != "GET" for v in methods) if methods else body:
            return VARIABLE_ENDPOINT
    return None


# ---------------------------------------------------------------- gh aliases
BLOCK_SCALAR = re.compile(r"^[|>][+-]?\d*$")


def alias_config():
    """(state, {name: expansion}) from gh's config file: "none" (no file), "unreadable" or "ok".
    A block scalar (`name: |-` and indented lines) is read as one multi-line expansion."""
    home = os.environ.get("GATE_HOME") or os.path.expanduser("~")
    if os.environ.get("GH_CONFIG_DIR"):
        d = os.environ["GH_CONFIG_DIR"]
    elif os.environ.get("XDG_CONFIG_HOME"):
        d = os.path.join(os.environ["XDG_CONFIG_HOME"], "gh")
    else:
        d = os.path.join(home, ".config", "gh")
    p = os.path.join(d, "config.yml")
    if not os.path.exists(p):
        return "none", {}
    try:
        with open(p, encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
    except OSError:
        return "unreadable", {}
    out, inside, i = {}, False, 0
    while i < len(lines):
        ln = lines[i]
        i += 1
        if re.match(r"aliases:\s*(#.*)?$", ln):
            inside = True
        elif inside and ln[:1] in (" ", "\t"):
            m = re.match(r"(\s+)([^\s:#][^:]*?):\s*(.*?)\s*$", ln)
            if not m:
                continue
            v = m.group(3)
            if BLOCK_SCALAR.match(v):
                indent, parts = len(m.group(1)), []
                while i < len(lines) and (not lines[i].strip() or len(lines[i]) - len(lines[i].lstrip()) > indent):
                    parts.append(lines[i].strip())
                    i += 1
                v = "\n".join(parts)
            elif len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                v = v[1:-1]
            out[m.group(2)] = v
        elif ln.strip() and not ln.lstrip().startswith("#"):
            inside = False
    return "ok", out


def judge_alias_use(word):
    state, aliases = alias_config()
    if state == "unreadable":
        return ("merge-alias", f"gh {word} is not a built-in command and the gh config cannot be read, so an alias "
                "that merges cannot be ruled out.")
    exp, seen = aliases.get(word), 0
    while exp is not None and seen < 6:
        seen += 1
        if exp.lstrip().startswith("!"):
            # A shell alias runs arbitrary shell: judged only when it is plainly harmless.
            if re.search(r"merge|enqueue|[$`]", exp, re.I):
                return ("merge-alias", f"the gh alias {word} is a shell alias (starts with !) holding a merge word, "
                        "a $ or a backtick, so it cannot be judged.")
            return None
        if MERGE_TEXT.search(exp) or ALIAS_MERGE.search(exp):
            return ("merge-alias", f"the gh alias {word} expands to a merge; use gh pr merge with the approval phrase.")
        first = exp.split()[0] if exp.split() else ""
        exp = aliases.get(first)
    return None


def unsure(word):
    """A word that is not literal: a variable, substitution, backtick or glob."""
    return dynamic(word) or any(c in word for c in "*?[{")


def judge_gh(e):
    """(hit or None, True when it is a `gh pr merge`)."""
    pos, flags = parse_gh(e["args"])
    base = e.get("dir") if e.get("state") == "known" else None
    base = base or PAYLOAD_CWD or None
    if pos and (unsure(pos[0]) or (pos[0] in ("pr", "alias") and len(pos) > 1 and unsure(pos[1]))):
        return ("merge-dynamic", "a word that names the gh command (group, subcommand or alias) is a variable, "
                "substitution or glob, so the gate cannot tell whether this merges; write the command literally."), False
    if len(pos) >= 2 and pos[0] == "pr" and pos[1] == "merge":
        return judge_merge(pos, flags), True
    if pos[:1] == ["api"]:
        return judge_api(pos, flags, base), False
    if pos[:1] == ["alias"]:
        if pos[1:2] and pos[1] in ("set", "import"):
            return ("merge-alias", "gh alias set/import can hide a merge inside an alias; the gate denies it."), False
        return None, False
    if pos and pos[0] not in BUILTINS:
        return judge_alias_use(pos[0]), False
    return None, False


CONFIG_ENV = re.compile(r"\b(?:GH_CONFIG_DIR|XDG_CONFIG_HOME)\b")


# ---------------------------------------------------------------- scripts
SHELLISH = set(cd.SHELLS) | {"source", "."}
SUFFIXES = (".sh", ".bash", ".zsh", ".py", ".mjs", ".js", ".rb", ".pl")
READERS = {"cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "wc", "diff", "cmp", "ls",
           "stat", "file", "nl", "bat", "tac", "sort", "uniq", "md5sum", "sha1sum", "sha256sum", "shasum",
           "cksum", "chmod", "chown", "touch", "rm", "cp", "mv", "ln", "git", "gh", "echo", "printf",
           "test", "[", "[[", "cd", "pushd", "realpath", "readlink", "basename", "dirname", "tee", "jq",
           "sed", "awk", "gawk", "shellcheck", "shfmt", "ruff", "mypy", "flake8", "pyflakes", "pylint",
           "man", "vim", "vi", "nano", "view", "code", "open", "xdg-open"}
OUT_REDIR = {">", ">>", ">|", "&>", "&>>", ">&"}
ASSIGN = re.compile(r"^[A-Za-z_]\w*\+?=")
# The maintainer's own suite and checker: exempt from the script-contents rule by path, exactly these two.
EXEMPT_SCRIPT = re.compile(r"(?:ai-code-agents/claude|\.claude(?:-personal)?)/local-hooks/"
                           r"(?:tests/run-merge-gate-tests\.sh|_merge-gate-check\.py)$")
HEREDOC = re.compile(r"<<-?\s*(['\"]?)(\w+)\1[^\n]*\n(.*?)\n\s*\2\s*(?:\n|$)", re.S)


def is_script(path):
    if path.endswith(SUFFIXES):
        return True
    try:
        with open(path, "rb") as f:
            return f.read(2) == b"#!"
    except OSError:
        return False


def segments(text):
    try:
        toks = cd._tokens(text)[0]
    except ValueError:
        return []
    segs, cur, skip = [], [], False
    for kind, t in toks:
        if kind == "o" and t not in cd.REDIR_OPS:
            segs.append(cur)
            cur, skip = [], False
        elif kind == "o":
            skip = t in OUT_REDIR
        elif skip:
            skip = False
        else:
            cur.append(t)
    segs.append(cur)
    return segs


def command_index(words):
    idx = 0
    while idx < len(words) and (ASSIGN.match(words[idx]) or (words[idx] in cd.PFX and words[idx] not in WRAPPERS)
                                or words[idx].startswith("-") or cd.DURATION.match(words[idx])):
        idx += 1
    return idx


def script_hits(cmd, cwd, bodies):
    """(script word or None, ran): the first script file named on the line (or in a
    followed body) whose text holds merge text; ran is True when some segment runs a
    file (a shell given a file, or a path with a /), whether or not it can be read."""
    ran = False
    for text, base in [(cmd, cwd)] + [(t, d or cwd) for t, d in bodies]:
        here = base
        for words in segments(text):
            idx = command_index(words)
            if idx >= len(words):
                continue
            name = os.path.basename(words[idx])
            if name in ("cd", "pushd") and len(words) == idx + 2:
                d = resolve(words[idx + 1], here)
                if d:
                    here = d
                continue
            if name in READERS:
                continue
            flags_in = [w for w in words[idx + 1:] if w.startswith("-")]
            if (name in SHELLISH and "-n" in flags_in) \
                    or (name in ("node", "nodejs", "ruby", "perl") and {"--check", "-c"} & set(flags_in)) \
                    or (name.startswith("python") and "-m" in flags_in):
                continue  # a syntax check or module run that does not run the named file
            cands = []  # (word, a shell was told to run it, so no suffix or shebang is needed)
            if name in SHELLISH:
                rest = words[idx + 1:]
                if not any(w.startswith("-") and re.match(r"-\w*c", w) for w in rest):
                    first = [w for w in rest if not w.startswith("-")][:1]
                    cands.extend((w, True) for w in first)
                    ran = ran or bool(first)
            if "/" in words[idx]:
                ran = True
            cands.extend((w, False) for w in words[idx:])
            for w, forced in cands:
                p = resolve(w, here)
                if not p or not os.path.isfile(p) or os.path.getsize(p) > FILE_LIMIT:
                    continue
                if not forced and not is_script(p):
                    continue
                if EXEMPT_SCRIPT.search(p) or EXEMPT_SCRIPT.search(os.path.normpath(os.path.join(here or "/", w))):
                    continue
                body = read_text(p)
                if body is not None and MERGE_TEXT.search(body):
                    return w, True
    return None, ran


def executed_text_hit(cmd, ran):
    """A reason when merge text is in command position or in text a shell is fed, else None:
    quoted arguments to commands that only record or display text are not judged."""
    for text in cd.fed_texts(cmd):
        if MERGE_TEXT.search(text):
            return "text fed to a shell (piped, a here-string or a here-document) holds merge text"
    for words in segments(cmd):
        idx = command_index(words)
        if idx < len(words) and dynamic(words[idx]):
            rest = words[idx + 1:]
            if any("merge" in w.lower() for w in rest) or ("pr" in rest and any(dynamic(w) for w in rest)):
                return "a command named through a variable or substitution is followed by merge words"
    why = merge_var_hit(cmd)
    if why:
        return why
    if ran and any(MERGE_TEXT.search(m.group(3)) for m in HEREDOC.finditer(cmd)):
        return "a here-document holds merge text and the same line runs a file (the file is written and run in one command)"
    return None


def merge_var_hit(cmd):
    """A variable assigned merge text on the line and then executed (eval, a shell -c, the command word,
    any command that is not a plain reader) is denied; one that is only recorded or shown is not."""
    names = set()
    for words in segments(cmd):
        for w in words:
            if w in ("export", "declare", "local", "readonly", "typeset"):
                continue
            m = re.match(r"^([A-Za-z_]\w*)\+?=(.*)$", w, re.S)
            if not m:
                break
            if MERGE_TEXT.search(m.group(2)):
                names.add(m.group(1))
    if not names:
        return None

    def refs(w):
        return any(re.search(r"\$\{?%s\b" % re.escape(v), w) for v in names)
    for words in segments(cmd):
        idx = command_index(words)
        if idx >= len(words):
            continue
        if refs(words[idx]) or (os.path.basename(words[idx]) not in READERS and any(refs(w) for w in words[idx + 1:])):
            return "a variable assigned merge text on this line is executed"
    return None


WRAPPERS = {"find", "xargs", "watch", "script", "flock", "busybox", "strace", "ltrace", "ssh", "parallel", "fish"}
INNER_START = set(cd.SHELLS) | {"gh", "fish", "eval", "env"}


def wrapper_inners(cmd):
    """([inner command texts], dynamic): for wrappers the walker does not unwrap (find -exec, xargs, watch,
    script -c, flock, busybox, strace, ssh, parallel, fish -c) the words from the first gh or shell word on,
    and every quoted word holding a space; dynamic when a wrapper has a variable or substitution in its words."""
    inners, dyn = [], False
    for words in segments(cmd):
        idx = command_index(words)
        if idx >= len(words) or os.path.basename(words[idx]) not in WRAPPERS:
            continue
        rest = words[idx + 1:]
        dyn = dyn or any(dynamic(w) for w in rest)
        for k, w in enumerate(rest):
            if os.path.basename(w) in INNER_START:
                inner = rest[k:]
                while inner and inner[-1] in (";", "+", "\\;"):  # find -exec terminator
                    inner = inner[:-1]
                inners.append(shlex.join(inner))
                break
        inners.extend(w for w in rest if " " in w and not w.startswith("-"))
    return inners, dyn


# ---------------------------------------------------------------- tripwire
PATH = r"\.claude[^/\s'\"]*/projects/[^\s'\"]*\.jsonl"
LOOSE = r"[^\s'\"]*\.jsonl"
OFFFILE = r"[^\s'\"]*merge-gate\.off"
# The gate and every file it sources or imports (merge-gate.sh sources _gate-common.sh; the checker
# imports _cmd_dirs.py, which loads _git-cmd-scan.py, which loads _bash-write-check.py).
PROTECTED = ("merge-gate.sh", "_merge-gate-check.py", "_gate-common.sh", "_cmd_dirs.py", "_git-cmd-scan.py",
             "_bash-write-check.py")
_PROT = "|".join(re.escape(n) for n in PROTECTED)
GATEFILE = r"[^\s'\"]*\.claude[^/\s'\"]*/local-hooks/(?:" + _PROT + ")"
IGN = re.I
# The live omp gate files: ~/.omp/agent/extensions links to the primary checkout's omp/extensions, and omp loads
# every extension from that tree (claude-hook-bridge/ and delegate-gate/ are the bridge and the omp delegate gate,
# but a new folder next to them would be loaded the same way). So the whole tree is protected: the link, every folder
# and file below it, and a code file straight under it. Only a plain doc file straight under it (OMP_DOC_EXT) is left
# alone. OMP_DIRS names the known folders; it is used only to expand globs that match nothing on disk.
OMP_DIRS = ("claude-hook-bridge", "delegate-gate")
OMP_DOC_EXT = (".md", ".txt")
OMPPATH = (r"[^\s'\"]*\.omp/agent/extensions(?:/(?![^/\s'\"]*\.(?:md|txt)(?=[\s'\")]|$))[^\s'\"]*|(?=[\s'\")]|$))")


def write_forms(P):
    return [
        re.compile(r">\s*[\"']?\S*" + P, IGN),
        re.compile(r"\b(?:tee|touch)\b[^;&|\n]*" + P, IGN),
        re.compile(r"\bsed\b[^;&|\n]*(?:\s-[A-Za-z]*i|\s--in-place)[^;&|\n]*" + P, IGN),
        re.compile(r"\bperl\b[^;&|\n]*\s-[A-Za-z]*i[^;&|\n]*" + P, IGN),
        re.compile(r"\bawk\b[^;&|\n]*-i\s*inplace[^;&|\n]*" + P, IGN),
        re.compile(r"\b(?:cp|ln|install|rsync)\b[^;&|\n]*" + P + r"[\"')]*\s*$", IGN),
        re.compile(r"\b(?:mv|rm|truncate)\b[^;&|\n]*" + P, IGN),
        re.compile(r"\bdd\b[^;&|\n]*\bof=\S*" + P, IGN),
    ]


FORMS_T, FORMS_LOOSE = write_forms(PATH), write_forms(LOOSE)
FORMS_OFF, FORMS_GATE = write_forms(OFFFILE), write_forms(GATEFILE)
# The cp/ln/install/rsync form is left to omp_bash, which finds the destination (the regex took the last word as it is, so
# copying out of the folder with -t was denied).
FORMS_OMP = [f for k, f in enumerate(write_forms(OMPPATH)) if k != 5]
FORM_OMP_COPY = write_forms(OMPPATH)[5]  # the cp/ln/install/rsync form, for wrapped copies only (see tripwire_bash)
OMP_WRITEISH = re.compile(r">|\b(?:tee|touch|sed|perl|awk|cp|ln|install|rsync|mv|rm|truncate|dd)\b")
COPY_VERBS = ("cp", "ln", "install", "rsync")
PROJECTS_CD = re.compile(r"\b(?:cd|pushd)\s+[\"']?\S*\.claude[^/\s'\"]*/projects\b", IGN)
ASSIGN_PATH = re.compile(r"\b(\w+)=[\"']?([^\s;&|\"']*(?:" + PATH + r"|" + OFFFILE + r"|" + GATEFILE + r"|" + OMPPATH + r"))", IGN)
TRANSCRIPT_FILE = re.compile(r"/\.claude[^/]*/projects/.+\.jsonl$", IGN)
GATE_FILE = re.compile(r"/\.claude[^/]*/local-hooks/(?:" + _PROT + ")$")
GATE_NAMES = PROTECTED
TRIPWIRE_WHY = ("this writes to a Claude Code transcript file (*.jsonl under a projects/ folder of ~/.claude*). "
                "The merge approval is read from the transcript, so the gate never lets a tool call edit one.")
SWITCH_WHY = ("this changes the merge gate's off-file or its own script. The gate is switched off by the person "
              "(with ! at the prompt, or by hand), never by a tool call.")


OMP_NAME = re.compile(r"/\.omp/agent/extensions(?:/(.*))?$", re.S)


def _omp_rel(rel):
    """True when `rel` (what lies below the extensions folder, '' for the folder itself) is protected: everything but a
    plain doc file straight under it."""
    parts = [x for x in rel.split(os.sep) if x]
    return not parts or len(parts) > 1 or not parts[0].lower().endswith(OMP_DOC_EXT)


def _omp_tree(path, home):
    """True when `path` is the live omp extensions tree or lies in it. The path is resolved PHYSICALLY (realpath on the
    raw path, so a `..` after a symlink climbs out of the symlink's target, as the kernel does), and compared with the
    ~/.omp link and the real folder behind it. Separately, a path that names `.omp/agent/extensions` (as written, or
    resolved) is protected whatever HOME is, so an empty or wrong HOME cannot hide the tree."""
    ext = os.path.join(home, ".omp", "agent", "extensions")
    real = os.path.realpath(path)
    for base in {ext, os.path.realpath(ext)}:
        if real == base:
            return True
        if real.startswith(base + os.sep) and _omp_rel(real[len(base) + 1:]):
            return True
    for cand in {os.path.normpath(path), real}:
        m = OMP_NAME.search(cand)
        if m and _omp_rel(m.group(1) or ""):
            return True
    return False


def omp_why(path):
    return (f"{path} is one of the live omp gate files (the hook bridge or the delegate gate under "
            "~/.omp/agent/extensions, which links to the primary checkout), and a tool call never edits them in place. "
            "Make the change in a git worktree of this repo (git worktree add -b <branch> ~/worktrees/<repo>-<slug> "
            "origin/main); it goes live when it is merged and the primary checkout is updated with git pull --ff-only.")


def in_projects(cwd):
    return bool(cwd) and bool(re.search(r"\.claude[^/]*/projects(?:/|$)", cwd, IGN))


def tripwire_file(path, cwd=""):
    if not path:
        return None
    home = os.environ.get("GATE_HOME") or os.path.expanduser("~")
    p = home + path[1:] if path == "~" or path.startswith("~/") else path
    if not os.path.isabs(p) and cwd:
        p = os.path.join(cwd, p)
    cands = (os.path.normpath(p), os.path.realpath(p))  # the omp tree below is judged on the raw p: physical resolution
    for cand in cands:
        if TRANSCRIPT_FILE.search(cand):
            return ("transcript-write", TRIPWIRE_WHY)
        if os.path.basename(cand) == "merge-gate.off" or GATE_FILE.search(cand):
            return ("gate-switch", SWITCH_WHY)
    real = cands[1]
    if _omp_tree(p, home):
        return ("omp-gate-files", omp_why(real))
    for base in (".claude", ".claude-personal"):
        for n in GATE_NAMES:
            if os.path.realpath(os.path.join(home, base, "local-hooks", n)) == real:
                return ("gate-switch", SWITCH_WHY)
    return None


# ---- omp gate files in shell commands: words, paths and the destination, judged by verb ----
def _omp_brace(word):
    out, todo = [], [word]
    while todo and len(out) < 64:
        w = todo.pop()
        m = re.search(r"\{([^{}]*,[^{}]*)\}", w)
        if not m:
            out.append(w)
            continue
        todo.extend(w[:m.start()] + alt + w[m.end():] for alt in m.group(1).split(","))
    return out


def _omp_home(word, home):
    word = re.sub(r"^~(?=/|$)", lambda _m: home, word)
    return re.sub(r"\$\{HOME\}|\$HOME\b", lambda _m: home, word)


def _omp_path_hit(word, cwd, home, destroy):
    """The path (as written, normalised for the message) when `word` is, or lies under, an omp gate folder (or, with
    `destroy`, a parent of them). The judgement resolves the raw path physically (see _omp_tree)."""
    import fnmatch
    import glob
    ext = os.path.join(home, ".omp", "agent", "extensions")
    dirs = [os.path.join(ext, d) for d in OMP_DIRS]
    parents = [os.path.join(home, ".omp"), os.path.join(home, ".omp", "agent")] if destroy else []
    for w in _omp_brace(word):
        w = _omp_home(w, home)
        if not w or w.startswith("-"):
            continue
        raw = w if os.path.isabs(w) else os.path.join(cwd or "/", w)
        shown = os.path.normpath(raw)
        if any(c in raw for c in "*?["):
            if any(fnmatch.fnmatchcase(t, shown) for t in [ext] + dirs + parents):
                return shown
            if any(_omp_tree(m, home) for m in glob.glob(raw)):  # what the glob matches on disk, new folders included
                return shown
        elif shown in parents or os.path.realpath(raw) in parents or _omp_tree(raw, home):
            return shown
    return None


def _omp_words(seg):
    """Split one command segment into ('w', word) and ('r', '>') items like the shell does for quotes, backslashes and
    redirects: `x>path`, `x>>path`, `2>path` (the digits are the file descriptor, not a word) are a word or nothing,
    a redirect and the target word. A `>` inside quotes is part of the word."""
    toks, cur, has, q, i, n = [], [], False, None, 0, len(seg)

    def flush():
        nonlocal cur, has
        if has:
            toks.append(("w", "".join(cur)))
        cur, has = [], False

    while i < n:
        c = seg[i]
        if q == "'":
            if c == "'":
                q = None
            else:
                cur.append(c)
        elif q == '"':
            if c == '"':
                q = None
            elif c == "\\" and i + 1 < n and seg[i + 1] in '"\\$`':
                cur.append(seg[i + 1])
                i += 1
            else:
                cur.append(c)
        elif c in "'\"":
            q, has = c, True
        elif c == "\\" and i + 1 < n:
            cur.append(seg[i + 1])
            i += 1
            has = True
        elif c.isspace():
            flush()
        elif c == ">":
            if has and "".join(cur).isdigit():
                cur, has = [], False  # `2>`: a file descriptor
            else:
                flush()
            while i + 1 < n and seg[i + 1] == ">":
                i += 1
            toks.append(("r", ">"))
        else:
            cur.append(c)
            has = True
        i += 1
    flush()
    return toks


def _omp_segments(cmd):
    """Split on unquoted ; & | and newlines, so a quoted script (bash -c '...; ...') stays one segment. A quote that is
    never closed (an apostrophe in a heredoc body, say) falls back to a plain split of the rest, so nothing after it is
    hidden."""
    segs, cur, q, i, n, start, qstart = [], [], None, 0, len(cmd), 0, 0
    while i < n:
        c = cmd[i]
        if q:
            if c == q:
                q = None
            elif c == "\\" and q == '"' and i + 1 < n:
                cur.append(c)
                i += 1
                c = cmd[i]
            cur.append(c)
        elif c in "'\"":
            q, qstart = c, i
            cur.append(c)
        elif c == "\\" and i + 1 < n:
            cur.append(c)
            cur.append(cmd[i + 1])
            i += 1
        elif c in ";&|\n":
            segs.append("".join(cur))
            cur, start = [], i + 1
        else:
            cur.append(c)
        i += 1
    if q:
        segs.extend(re.split(r"[;&|\n]+", cmd[start:]))
    else:
        segs.append("".join(cur))
    return segs


SUDO_ARG_SHORT = {"-u", "-g", "-h", "-p", "-C", "-D", "-R", "-r", "-t", "-U", "-T"}
SUDO_ARG_LONG = {"--user", "--group", "--host", "--prompt", "--chdir", "--chroot", "--role", "--type", "--other-user",
                 "--command-timeout", "--close-from"}
ENV_ARG = {"-u", "-C", "-S", "--unset", "--chdir", "--split-string"}
SHELLS = ("bash", "sh", "zsh", "dash", "ksh")


def _omp_strip(args):
    """Drop the words in front of the real command: NAME=value assignments, sudo (with its option flags and their
    arguments), env (options and assignments), command, nohup, time, exec."""
    while args:
        w = args[0]
        name = os.path.basename(w)
        if "=" in w and not w.startswith("-"):
            args = args[1:]
        elif name in ("sudo", "doas", "command", "env", "nohup", "time", "exec", "nice"):
            args = args[1:]
            takes = SUDO_ARG_SHORT if name in ("sudo", "doas") else ENV_ARG if name == "env" else {"-n"} if name == "nice" else set()
            longs = SUDO_ARG_LONG if name in ("sudo", "doas") else set()
            while args:
                a = args[0]
                if a == "--":
                    args = args[1:]
                    break
                if not a.startswith("-") or a == "-":
                    if name == "env" and "=" in a:  # env NAME=value
                        args = args[1:]
                        continue
                    break
                args = args[1:]
                if a in takes or a in longs:  # the option takes the next word
                    args = args[1:]
        else:
            break
    return args


def _omp_script(verb, rest):
    """The shell text a `bash -c '...'` or `eval ...` runs, or None."""
    if verb == "eval":
        return " ".join(rest) if rest else None
    if verb in SHELLS:
        for j, a in enumerate(rest):
            if re.match(r"^-[A-Za-z]*c[A-Za-z]*$", a) and j + 1 < len(rest):
                return rest[j + 1]
            if not a.startswith("-") and a != "-":
                break
    return None


def omp_bash(cmd, cwd="", depth=0):
    """('omp-gate-files', why) when a shell write reaches the live omp gate files. Plain spellings only: words are
    split like the shell (quotes, glued redirects), ~ and $HOME expanded, paths resolved physically against the working
    directory (tracked through cd/pushd), `bash -c`, `sh -c`, `eval` and sudo/env prefixes are unwrapped, and the
    destination is picked by verb."""
    home = os.environ.get("GATE_HOME") or os.path.expanduser("~")
    cur = cwd or "/"
    cmd = cmd.replace(">|", ">")  # the noclobber override is a redirect; the segment split below would cut it at the |
    cmd = re.sub(r"&>(?!&)", ">", cmd)  # &> and &>> redirect both streams
    cmd = re.sub(r">&(?![\d-])", ">", cmd)  # >&file, but not 2>&1 or >&-
    for seg in _omp_segments(cmd):
        seg = seg.strip().lstrip("({ ")
        toks = _omp_words(seg)
        args, i = [], 0
        while i < len(toks):  # redirect targets are judged here; the redirect words leave the argument list
            if toks[i][0] == "w":
                args.append(toks[i][1])
                i += 1
                continue
            has_tgt = i + 1 < len(toks) and toks[i + 1][0] == "w"
            tgt = toks[i + 1][1] if has_tgt else ""
            i += 2 if has_tgt else 1
            hit = _omp_path_hit(tgt, cur, home, False) if tgt else None
            if hit:
                return ("omp-gate-files", omp_why(hit))
        args = _omp_strip(args)
        if not args:
            continue
        verb, rest = os.path.basename(args[0]), args[1:]
        script = _omp_script(verb, rest)
        if script is not None:
            if depth < 4:
                hit = omp_bash(script, cur, depth + 1)
                if hit:
                    return hit
            continue
        if verb in ("cd", "pushd"):
            tgt = next((a for a in rest if not a.startswith("-")), "~")
            if tgt != "-":
                tgt = _omp_home(tgt, home)
                cur = tgt if os.path.isabs(tgt) else os.path.join(cur, tgt)  # raw: `..` is resolved physically at use
            continue
        opts = [a for a in rest if a.startswith("-") and a != "-"]
        pos = [a for a in rest if not (a.startswith("-") and a != "-")]
        written = []
        destroy = verb == "rm"  # parents of the gate folders may not be removed; for mv this holds for sources only
        if verb in ("rm", "touch", "tee"):
            written = pos
        elif verb == "mv":
            tdir = None
            for j, a in enumerate(rest):
                if a in ("-t", "--target-directory") and j + 1 < len(rest):
                    tdir = rest[j + 1]
                elif a.startswith("--target-directory="):
                    tdir = a.split("=", 1)[1]
                elif re.match(r"^-t.+", a):
                    tdir = a[2:]
            if tdir:
                srcs = list(pos)
                if tdir in srcs:
                    srcs.remove(tdir)
            else:
                srcs = pos[:-1]
            for w in srcs:  # a source that is a parent of the gate folders (or a gate path) is moved away
                hit = _omp_path_hit(w, cur, home, True)
                if hit:
                    return ("omp-gate-files", omp_why(hit))
            written = [tdir] if tdir else pos[-1:]  # the destination: only a gate path counts
        elif verb == "truncate":
            sized = any(o in ("-s", "--size") for o in opts)
            written = [a for j, a in enumerate(pos) if not (sized and j == 0)]
        elif verb == "dd":
            written = [a[3:] for a in rest if a.startswith("of=")]
        elif verb in ("cp", "ln", "install", "rsync"):
            tdir = None
            for j, a in enumerate(rest):
                if verb == "rsync":  # for rsync -t is "keep times", not a target directory
                    break
                if a in ("-t", "--target-directory") and j + 1 < len(rest):
                    tdir = rest[j + 1]
                elif a.startswith("--target-directory="):
                    tdir = a.split("=", 1)[1]
                elif re.match(r"^-t.+", a):
                    tdir = a[2:]
            written = [tdir] if tdir else pos[-1:]
        elif verb == "sed" and any(re.match(r"^-[A-Za-z]*i|^--in-place", o) for o in opts):
            written = pos if any(o in ("-e", "-f") or o.startswith("--expression") for o in opts) else pos[1:]
        elif verb == "perl" and any(re.match(r"^-[A-Za-z]*i", o) for o in opts):
            skip = {rest[j + 1] for j, a in enumerate(rest[:-1]) if a in ("-e", "-E")}
            written = [a for a in pos if a not in skip]
        elif verb == "awk" and "-i" in rest and "inplace" in rest:
            written = [a for a in pos if a != "inplace"][1:]
        for w in reversed(written):  # the destination first, so the message names the file that is written
            hit = _omp_path_hit(w, cur, home, destroy)
            if hit:
                return ("omp-gate-files", omp_why(hit))
    return None


def tripwire_bash(cmd, cwd=""):
    low = cmd.lower()
    if (not any(k in low for k in (".jsonl", "merge-gate.off", "local-hooks", ".omp") + tuple(n.lower() for n in PROTECTED))
            and ".omp" not in (cwd or "").lower() and not OMP_WRITEISH.search(cmd)):
        return None  # a write can reach the omp tree by a symlink or the real path without naming ~/.omp, so any write-ish command goes on
    cmd = cmd.replace(">|", ">")  # >| is a redirect too (the segment split would cut it at the |)
    for var, val in ASSIGN_PATH.findall(cmd):  # F=<path>; ... "$F": judged with the path in place
        cmd = re.sub(r"\$\{%s\}|\$%s\b" % (re.escape(var), re.escape(var)), lambda _m, v=val: v, cmd)
    for seg in re.split(r"[;&|\n]+", cmd):
        if any(w.search(seg) for w in FORMS_T):
            return ("transcript-write", TRIPWIRE_WHY)
        if any(w.search(seg) for w in FORMS_OFF + FORMS_GATE):
            return ("gate-switch", SWITCH_WHY)
    hit = omp_bash(cmd, cwd)
    if hit:
        return hit
    for seg in re.split(r"[;&|\n]+", cmd):  # the plain regex forms, for spellings the word walk does not see
        first = seg.split()[:2]
        first = [os.path.basename(w) for w in first]
        # a segment that starts with a copy (or sudo/command/... and a copy) was judged by omp_bash, which finds the
        # destination; the end-anchored regex is only for wrapped copies (bash -c '...', then cp ..., sudo -u x cp ...)
        judged = bool(first) and (first[0] in COPY_VERBS or (len(first) > 1 and first[0] in ("sudo", "command", "env", "nohup", "time", "exec") and first[1] in COPY_VERBS))
        if any(w.search(seg) for w in FORMS_OMP) or (not judged and FORM_OMP_COPY.search(seg)):
            m = re.search(OMPPATH, seg, IGN)
            return ("omp-gate-files", omp_why(m.group(0) if m else "a path under ~/.omp/agent/extensions"))
    if PROJECTS_CD.search(cmd) or in_projects(cwd):  # in the projects folder: a write to a bare *.jsonl
        for seg in re.split(r"[;&|\n]+", cmd):
            if any(w.search(seg) for w in FORMS_LOOSE):
                return ("transcript-write", TRIPWIRE_WHY)
    if FORMS_T[0].search(cmd):
        return ("transcript-write", TRIPWIRE_WHY)
    return None


# ---------------------------------------------------------------- judge
def judge(cmd, cwd, tool, fpath):
    if os.environ.get("MERGE_GATE_TEST") == "1" and os.environ.get("MERGE_GATE_TEST_FAULT") == "1":
        raise RuntimeError("injected fault")
    if tool != "Bash":
        return tripwire_file(fpath, cwd)
    return tripwire_bash(cmd, cwd) or judge_bash(cmd, cwd, 0)


def cheap_bodies(entries, cwd, depth=0):
    """The wrapper bodies of a line that was not analysed, nested ones included (3 deep), as
    script_hits wants them: a script they run is still read."""
    out = []
    for e in entries:
        if e["kind"] == "body":
            out.append((e["text"], cwd))
            if depth < 2:
                out.extend(cheap_bodies(cd.cheap_gates(e["text"]), cwd, depth + 1))
    return out


def judge_bash(cmd, cwd, depth):
    bodies = []
    try:
        entries = cd.walk(cmd, cwd)
        try:
            bodies = cd.trace(cmd, cwd, strict=True)[1]
        except cd.Budget:
            raise
        except Exception:
            bodies = []
    except cd.Budget:
        entries = cd.cheap_gates(cmd)
        bodies = cheap_bodies(entries, cwd)
    if CONFIG_ENV.search(cmd) and any(e["kind"] == "gh" for e in entries):
        return ("merge-config", "this line sets GH_CONFIG_DIR or XDG_CONFIG_HOME next to a gh call, so the aliases the "
                "gate reads may not be the ones gh uses; run gh without redirecting its config.")
    for e in entries:
        if e["kind"] == "body":
            if MERGE_TEXT.search(e.get("text", "")):
                return ("unparsed-body", "a shell script body that cannot be parsed holds merge text, so it cannot be "
                        "judged; write the command outside the script text as a plain command.")
        elif e["kind"] == "git":
            for k, v in e.get("config", []):
                if k.lower().startswith("alias.") and (MERGE_TEXT.search(v or "") or unsure(v or "")):
                    return ("merge-alias", "a git -c alias holds merge text or a variable, so it cannot be judged.")
        elif e["kind"] == "gh":
            hit, is_merge = judge_gh(e)
            if not hit and not is_merge and (parse_gh(e["args"])[0][:1] == ["api"] or command_word(e["args"]) == "api"):
                base = e.get("dir") if e.get("state") == "known" else None
                hit = judge_api_strict(e["args"], base or PAYLOAD_CWD or None)
            if hit:
                return hit
    w, ran = script_hits(cmd, cwd, bodies)
    if w:
        return ("merge-script", f"the script {w} holds merge text; run the merge as a plain command, "
                "not inside a script.")
    why = executed_text_hit(cmd, ran)
    if why:
        return ("unjudged-text", why + ", so the gate cannot judge it. Write the merge as its own plain command.")
    inners, dyn = wrapper_inners(cmd)
    if dyn and MERGE_TEXT.search(cmd):
        return ("unjudged-text", "a wrapper (find -exec, xargs, ssh, ...) runs a variable or substitution and the line "
                "holds merge text, so the gate cannot judge it. Write the merge as its own plain command.")
    if depth < 3:
        for inner in inners:
            hit = judge_bash(inner, cwd, depth + 1)
            if hit:
                return hit
    return None


PAYLOAD_CWD = ""   # the payload's working directory, set by main()


def read_input():
    """(command, cwd, hook input). With CMD_STDIN=1 the shell gate sends `cwd NUL command NUL hook input`
    on stdin: the system limits the length of one environment string. Otherwise the CMD and CWD variables,
    with no hook input, so no approval can be found."""
    if os.environ.get("CMD_STDIN") == "1":
        cwd, _nul, rest = os.fsdecode(sys.stdin.buffer.read()).partition("\0")
        cmd, _nul, payload = rest.partition("\0")
        return cmd, cwd, payload
    return os.environ.get("CMD", ""), os.environ.get("CWD", ""), ""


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
    global PAYLOAD_CWD, RAW_PAYLOAD
    cmd, PAYLOAD_CWD, RAW_PAYLOAD = read_input()
    fpath = os.environ.get("FILE_PATH", "")
    tool = os.environ.get("TOOL", "Bash")
    arm_deadline(lambda: any(w in (cmd + " " + fpath).lower()
                             for w in ("merge", "enqueue", "alias", "graphql", ".jsonl", ".omp")),
                 "too-large\tmerge-gate could not judge this command in time; run it as its own short command.\n")
    try:
        hit = judge(cmd, PAYLOAD_CWD, tool, fpath)
    except Exception as ex:
        if MERGE_TEXT.search(cmd) or ".jsonl" in cmd.lower() or ".jsonl" in fpath.lower() \
                or ".omp" in cmd or ".omp" in fpath:
            print(f"fault\tmerge-gate could not judge this command: {type(ex).__name__}.")
        return
    if hit:
        print(f"{hit[0]}\t{hit[1]}")


if __name__ == "__main__":
    main()
