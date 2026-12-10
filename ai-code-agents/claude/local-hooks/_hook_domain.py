#!/usr/bin/env python3
"""Shared domain resolver for the hook router and for domain deny gates.

Which domain (craft, dfwsc, ...) does a hook payload belong to? The domain is
decided by the root folder that holds the MAIN checkout of the repo the call is
about. A linked worktree anywhere counts as its main repo's domain.

Module use:  domains_for_payload(payload_dict) -> list of domain names (maybe empty)
CLI use:     _hook_domain.py < payload.json   prints one domain name per line,
             nothing when unknown. Always exits 0.

Roots come from ~/.claude/hook-domains.conf (lines `name=path`, `~` expanded,
`#` comments, first match wins). Without the file the defaults are
craft=$HOME/craftDigital and dfwsc=$HOME/dfwsc. Python 3 standard library only.
A deny gate that uses this must fail closed: an empty answer means "unknown", so
the gate runs.
"""
import json
import os
import shlex
import signal
import subprocess
import sys
import time

FILE_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit", "Read"}


def _log(msg):
    try:
        base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.environ["HOME"], ".cache")
        d = os.path.join(base, "claude-hooks")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "hook-router.log"), "a", encoding="utf-8") as f:
            f.write("%s dom %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), msg.replace("\n", " ")[:500]))
    except Exception:
        pass


def load_roots(home=None):
    home = home or os.environ.get("HOME") or os.path.expanduser("~")
    conf = os.path.join(home, ".claude", "hook-domains.conf")
    roots = []
    try:
        with open(conf, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                name, path = line.split("=", 1)
                name, path = name.strip(), path.strip()
                if not name or not path:
                    continue
                if path.startswith("~"):
                    path = home + path[1:]
                roots.append((name, os.path.realpath(path)))
        if roots:
            return roots
        _log("hook-domains.conf has no valid lines; using the default roots")
    except OSError:
        pass
    return [("craft", os.path.realpath(os.path.join(home, "craftDigital"))),
            ("dfwsc", os.path.realpath(os.path.join(home, "dfwsc")))]


def main_checkout(d, deadline=None):
    """Root folder of the main checkout that holds directory d (a real, existing path).
    None when git did not answer in time (unknown)."""
    t = 10
    if deadline is not None:
        t = min(t, deadline - time.monotonic())
        if t <= 0:
            return None
    try:
        p = subprocess.Popen(
            ["git", "-C", d, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)
    except OSError:
        return d
    try:
        stdout, _ = p.communicate(timeout=t)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            p.communicate(timeout=1)
        except Exception:
            pass
        return None
    lines = stdout.splitlines()
    if p.returncode != 0 or len(lines) < 2:
        return d
    top = os.path.realpath(lines[0])
    common = os.path.realpath(lines[1])
    if os.path.basename(common) == ".git" and os.path.dirname(common) != top:
        return os.path.dirname(common)
    return top


DIR_FLAG_TOOLS = {"git", "make", "gmake", "tar", "env"}
OPS = {"&&", "||", ";", "|", "&", ";;", "(", ")"}


def _cd_targets(cmd, cwd):
    out = []
    try:
        lex = shlex.shlex(cmd, posix=True, punctuation_chars=True)
        lex.whitespace_split = True
        toks = list(lex)
    except ValueError:
        return out
    for i, t in enumerate(toks):
        if t in ("cd", "pushd"):
            for n in toks[i + 1:]:
                if n in OPS:
                    break
                if n.startswith("-"):
                    continue  # options such as -P, -L, --, and a bare - (previous dir)
                out.append(n)
                break
        elif t == "-C" and i > 0 and toks[i - 1] in DIR_FLAG_TOOLS and i + 1 < len(toks):
            out.append(toks[i + 1])
    res = []
    for p in out:
        p = os.path.expanduser(p)
        if "$" in p or "`" in p:
            continue
        res.append(p if os.path.isabs(p) else os.path.join(cwd or "", p))
    return res


def _existing_ancestor(d):
    """Nearest existing directory at or above d (a file tool may write into a new directory)."""
    d = os.path.abspath(d)
    while not os.path.isdir(d):
        parent = os.path.dirname(d)
        if parent == d:
            return None
        d = parent
    return d


def candidate_dirs(payload):
    cwd = payload.get("cwd") or os.environ.get("CLAUDE_PROJECT_DIR") or ""
    tool = payload.get("tool_name") or ""
    ti = payload.get("tool_input")
    ti = ti if isinstance(ti, dict) else {}
    if tool == "Bash" and isinstance(ti.get("command"), str):
        found = []
        cmd = ti["command"]
        try:
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            import _cmd_dirs
            for e in _cmd_dirs.walk(cmd, cwd):
                if e.get("state") == "known" and e.get("dir"):
                    found.append(e["dir"])
        except Exception:
            pass
        found += _cd_targets(cmd, cwd)
        return found + ([cwd] if cwd else [])  # targets and cwd both count: the union of their domains
    if tool in FILE_TOOLS:
        fp = ti.get("file_path") or ti.get("notebook_path")
        if isinstance(fp, str) and fp:
            if not os.path.isabs(fp):
                fp = os.path.join(cwd or "", fp)
            anc = _existing_ancestor(os.path.dirname(fp))
            return [anc] if anc else []
    return [cwd] if cwd else []


def domains_for_payload(payload, home=None, deadline=None):
    roots = load_roots(home)
    matched = []
    seen = set()
    for d in candidate_dirs(payload):
        try:
            real = os.path.realpath(d)
        except (OSError, ValueError):
            continue
        if not os.path.isdir(real):
            continue
        main = main_checkout(real, deadline)
        if main is None:
            continue
        main = os.path.realpath(main)
        for name, root in roots:
            if main == root or main.startswith(root.rstrip(os.sep) + os.sep):
                if name not in seen:
                    seen.add(name)
                    matched.append(name)
                break
    return matched


def main():
    try:
        payload = json.loads(sys.stdin.read())
        if not isinstance(payload, dict):
            return 0
        for n in domains_for_payload(payload):
            print(n)
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
