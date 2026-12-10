#!/usr/bin/env python3
"""Domain hook router (entry: hook-router.sh <Event> --budget <seconds>).

Finds the child hooks under domains/<domain>/<Event>/, keeps those whose domain
matches the repo the call is about (resolver: _hook_domain.py), and runs them.
One child is exec'd with the same stdin, so its exit code, stdout and stderr are
native. Several children run in parallel, each in its own process group, and
their results are merged per event (see domains/README.md). A router fault is
logged and exits 0. Python 3 standard library only.
"""
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time

START = time.monotonic()
HERE = os.path.dirname(os.path.abspath(__file__))
TOOL_EVENTS = {"PreToolUse", "PostToolUse", "PostToolUseFailure"}
TEXT_CONTEXT_EVENTS = {"UserPromptSubmit", "SessionStart", "PostToolUse", "PostToolUseFailure"}
RANK = {"deny": 4, "defer": 3, "ask": 2, "allow": 1}
EVENT_RE = re.compile(r"^[A-Za-z]+$")


def log(msg):
    try:
        base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.environ["HOME"], ".cache")
        d = os.path.join(base, "claude-hooks")
        os.makedirs(d, exist_ok=True)
        p = os.path.join(d, "hook-router.log")
        try:
            if os.path.getsize(p) > 262144:
                os.replace(p, p + ".1")
        except OSError:
            pass
        with open(p, "a", encoding="utf-8") as f:
            f.write("%s py %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), msg.replace("\n", " ")[:500]))
    except Exception:
        pass


def parse_headers(path):
    h = {"matcher": None, "timeout": None, "swallow": False, "payload_regex": None}
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for _, line in zip(range(20), f):
                m = re.match(r"#\s*matcher:\s*(.+?)\s*$", line)
                if m:
                    h["matcher"] = m.group(1)
                m = re.match(r"#\s*timeout:\s*(\d+)\s*$", line)
                if m:
                    h["timeout"] = int(m.group(1))
                m = re.match(r"#\s*payload-regex:\s*(.+?)\s*$", line)
                if m:
                    h["payload_regex"] = m.group(1)
                if re.match(r"#\s*swallow-errors\s*$", line):
                    h["swallow"] = True
    except OSError:
        pass
    return h


def list_children(event, tool_name, raw=""):
    out = []
    root = os.path.join(HERE, "domains")
    try:
        domains = sorted(os.listdir(root))
    except OSError:
        return out
    for dom in domains:
        d = os.path.join(root, dom, event)
        try:
            names = sorted(os.listdir(d))
        except OSError:
            continue
        for n in names:
            p = os.path.join(d, n)
            if n[0] in "._" or not os.path.isfile(p) or not os.access(p, os.X_OK):
                continue
            h = parse_headers(p)
            if event in TOOL_EVENTS and h["matcher"] is not None:
                try:
                    if not re.fullmatch(h["matcher"], tool_name):
                        continue
                except re.error:
                    log("bad matcher in %s" % p)
                    continue
            if h["payload_regex"] is not None:
                try:
                    if not re.search(h["payload_regex"], raw, re.S):
                        continue
                except re.error:
                    log("bad payload-regex in %s" % p)
                    continue
            out.append({"domain": dom, "name": n, "path": p, **h})
    return out


def deadline(budget):
    """One monotonic deadline from router start, leaving a margin inside --budget."""
    return START + max(budget - 2, 1)


def child_timeout(c, budget):
    t = c["timeout"] if c["timeout"] is not None else 10
    return max(0.2, min(t, deadline(budget) - time.monotonic()))


def run_child(c, data, budget, res, idx):
    t = child_timeout(c, budget)
    try:
        p = subprocess.Popen([c["path"]], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, start_new_session=True)
    except OSError as e:
        log("cannot start %s: %s" % (c["name"], e))
        res[idx] = (c, None, b"", b"")
        return
    try:
        out, err = p.communicate(data, timeout=t)
        res[idx] = (c, p.returncode, out, err)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            p.communicate(timeout=1)
        except Exception:
            pass
        log("timeout after %ss: %s" % (t, c["name"]))
        res[idx] = (c, None, b"", b"")
    except Exception as e:
        log("error running %s: %s" % (c["name"], e))
        res[idx] = (c, None, b"", b"")


def text(b):
    return b.decode("utf-8", errors="replace")


def string_field(obj, key, name):
    """Ignore malformed fields, not the rest of this child or its siblings."""
    value = obj.get(key, "")
    if isinstance(value, str):
        return value
    log("invalid %s from %s: expected string" % (key, name))
    return ""


def merge(event, results):
    """results: list of (child, rc, stdout_bytes, stderr_bytes), sorted by child. Returns (rc, stdout_text, stderr_text)."""
    rc_any2 = False
    errs = []
    objs = []  # (name, dict)
    plain = []  # (name, text)
    for c, rc, out, err in results:
        name = c["name"]
        if c["swallow"] and rc is not None:
            rc, err = 0, b""
        if rc is None:
            continue
        if rc not in (0, 2):
            log("non-blocking error exit %s from %s" % (rc, name))
            continue
        if rc == 2:
            rc_any2 = True
            if text(err).strip():
                errs.append(text(err).rstrip("\n"))
        s = text(out).strip()
        if not s:
            continue
        obj = None
        try:
            obj = json.loads(s)
        except ValueError:
            obj = None
        if isinstance(obj, dict):
            objs.append((name, obj))
        elif rc == 0:
            plain.append((name, s))
    ctx = []
    decisions = []  # (level, reason)
    updated = []
    blocks = []
    stops = []
    sysmsgs = []
    suppress = []
    extra = {}  # unknown hookSpecificOutput fields: first child (by name order) wins a conflict
    KNOWN = {"hookEventName", "additionalContext", "permissionDecision", "permissionDecisionReason", "updatedInput"}
    for name, o in objs:
        hso = o.get("hookSpecificOutput")
        hso = hso if isinstance(hso, dict) else {}
        if isinstance(hso.get("additionalContext"), str) and hso["additionalContext"]:
            ctx.append((name, hso["additionalContext"]))
        for k, v in hso.items():
            if k in KNOWN:
                continue
            if k not in extra:
                extra[k] = v
            elif extra[k] != v:
                log("conflicting hookSpecificOutput.%s from several hooks; keeping the first" % k)
        if event == "PreToolUse":
            lvl = string_field(hso, "permissionDecision", name)
            reason = string_field(hso, "permissionDecisionReason", name)
            if lvl not in RANK:
                legacy = {"approve": "allow", "block": "deny"}.get(string_field(o, "decision", name))
                if legacy:
                    lvl, reason = legacy, string_field(o, "reason", name)
            if lvl in RANK:
                decisions.append((lvl, reason))
            if "updatedInput" in hso and isinstance(hso["updatedInput"], dict):
                updated.append(hso["updatedInput"])
        elif string_field(o, "decision", name) == "block":
            blocks.append(string_field(o, "reason", name))
        if o.get("continue") is False:
            stops.append(string_field(o, "stopReason", name))
        if isinstance(o.get("systemMessage"), str) and o["systemMessage"]:
            sysmsgs.append(o["systemMessage"])
        suppress.append(o.get("suppressOutput") is True)
    if event in TEXT_CONTEXT_EVENTS:
        ctx += plain
    result = {}
    hso_out = {}
    if ctx:
        hso_out["additionalContext"] = "\n".join("[%s] %s" % (n, v) for n, v in ctx)
    if event == "PreToolUse":
        final = None
        reasons = []
        if decisions:
            final = max((d[0] for d in decisions), key=lambda k: RANK[k])
            reasons = [d[1] for d in decisions if d[0] == final and d[1]]
        uniq = []
        for u in updated:
            if u not in uniq:
                uniq.append(u)
        if len(uniq) > 1:
            final = "deny"
            reasons.append("conflicting updatedInput from several hooks")
        elif len(uniq) == 1 and final != "deny":
            hso_out["updatedInput"] = uniq[0]
        if final:
            hso_out["permissionDecision"] = final
            if reasons:
                hso_out["permissionDecisionReason"] = "\n".join(reasons)
    for k, v in extra.items():
        hso_out[k] = v
    if hso_out:
        hso_out["hookEventName"] = event
        result["hookSpecificOutput"] = hso_out
    if blocks:
        result["decision"] = "block"
        result["reason"] = "\n".join(b for b in blocks if b)
    if stops:
        result["continue"] = False
        result["stopReason"] = "\n".join(s for s in stops if s)
    if sysmsgs:
        result["systemMessage"] = "\n".join(sysmsgs)
    if result and suppress and all(suppress):
        result["suppressOutput"] = True
    stdout = json.dumps(result) + "\n" if result else ""
    return (2 if rc_any2 else 0), stdout, "\n".join(errs) + ("\n" if errs else "")


def run_single(c, data, budget):
    """One matching child: same stdin bytes, stdout and stderr inherited (byte-identical), exit code
    passed through, header timeout enforced on its process group. With swallow-errors the child's
    stderr is dropped, its exit becomes 0 and stdout is kept."""
    t = child_timeout(c, budget)
    tf = tempfile.TemporaryFile()
    tf.write(data)
    tf.flush()
    tf.seek(0)
    sys.stdout.flush()
    try:
        p = subprocess.Popen([c["path"]], stdin=tf, stderr=subprocess.DEVNULL if c["swallow"] else None,
                             start_new_session=True)
    except OSError as e:
        log("cannot start %s: %s" % (c["name"], e))
        return 0
    try:
        rc = p.wait(timeout=t)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            p.wait(timeout=1)
        except Exception:
            pass
        log("timeout after %ss: %s" % (t, c["name"]))
        return 0
    if c["swallow"]:
        return 0
    return rc if rc >= 0 else 128 - rc


def run(argv):
    if not argv or not EVENT_RE.match(argv[0]):
        log("bad arguments: %s" % " ".join(argv))
        return 0
    event = argv[0]
    budget = 60
    if "--budget" in argv:
        try:
            budget = int(argv[argv.index("--budget") + 1])
        except (ValueError, IndexError):
            log("bad --budget")
    data = sys.stdin.buffer.read()
    try:
        payload = json.loads(data.decode("utf-8", errors="replace"))
        if not isinstance(payload, dict):
            raise ValueError("payload is not an object")
    except ValueError as e:
        log("bad stdin for %s: %s" % (event, e))
        return 0
    tool_name = payload.get("tool_name") if isinstance(payload.get("tool_name"), str) else ""
    children = list_children(event, tool_name, data.decode("utf-8", errors="replace"))
    if not children:
        return 0
    sys.path.insert(0, HERE)
    import _hook_domain
    domains = _hook_domain.domains_for_payload(payload, deadline=deadline(budget))
    if deadline(budget) - time.monotonic() < 0.3:
        log("no time left after resolving the domain for %s" % event)
        return 0
    chosen = sorted((c for c in children if c["domain"] in domains), key=lambda c: (c["name"], c["domain"]))
    if not chosen:
        return 0
    if len(chosen) == 1:
        return run_single(chosen[0], data, budget)
    res = [None] * len(chosen)
    threads = [threading.Thread(target=run_child, args=(c, data, budget, res, i)) for i, c in enumerate(chosen)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    rc, out, err = merge(event, [r for r in res if r is not None])
    if out:
        sys.stdout.write(out)
        sys.stdout.flush()
    if err:
        sys.stderr.write(err)
        sys.stderr.flush()
    return rc


def main():
    try:
        rc = run(sys.argv[1:])
    except SystemExit:
        raise
    except BaseException as e:  # a router fault never blocks the session
        log("fault: %r" % (e,))
        return 0
    return rc


if __name__ == "__main__":
    sys.exit(main())
