#!/usr/bin/env python3
"""Helper for delegate-gate.sh: print the first high-confidence file-write
target in a Bash command, or nothing. Any parse problem prints nothing (allow).

Detects: output redirection to a real file (> >> &> N> >|), `tee`, and in-place
editors (sed -i, perl -i, awk -i inplace). Quoted text is never a redirect.
Out of scope on purpose: cp, mv, rm, git, package managers, interpreters
writing files. This closes an obvious bypass; it is not a sandbox.

A target written as a variable (`> "$F"`, `tee "$OUT"`, `sed -i s/a/b/ "$F"`)
is judged like the literal path when the variable is set by a plain literal
assignment certain to have run on the same line (_cmd_dirs.certain_env and
subst: one resolver, not a second one here). Command bodies (`bash -c`,
`sh -c`, `eval`, `env -S`; three deep, found by _cmd_dirs.trace) are scanned
the same way, each with its own assignments. A target that still cannot be
resolved (`f=$(mktemp); cmd > "$f"`, an environment variable, a loop
variable, an unquoted `${F}`) stays ALLOWED. This is deliberate: writing to a
temporary file through a variable is an everyday pattern, and this gate does
not deny on an unknown target. If _cmd_dirs.py cannot be imported, only
literal targets in the line itself are judged, as before (one note on stderr).
Limits: a relative target is judged as written (`cd <allowed dir> && echo > f` is
denied, also in a body); cp, mv, install, dd, truncate, touch, mkdir and rm are not
writes here; an unexported outer variable is assumed visible in a bash -c body.
A name reassigned from a command, expansion, glob, brace or other non-literal
value is unknown, never its old value (_cmd_dirs.certain_literal).

Env: CMD (the command), GATE_HOME, GATE_SCRATCH. Allowlist mirrors the
Edit/Write case statement in delegate-gate.sh (config, memory, plans, the
scratchpad and the Craft Stack runtime folder */.craft/runtime/*, also written
relative as .craft/runtime/*).
"""
import fnmatch
import os
import re
import shlex
import sys

SAFE = {"/dev/null", "/dev/stdout", "/dev/stderr"}
REDIR = {">", ">>", "&>", "&>>", ">|"}
CMD_PREV = {";", "&&", "||", "|", "|&", "&", "(", "{", "then", "do", "else", "!",
            "if", "elif", "while", "until", "sudo", "xargs", "exec", "time",
            "command", "env", "-exec", "-execdir", "-ok", "-okdir"}
HOME = os.environ.get("GATE_HOME", "")
SCRATCH = os.environ.get("GATE_SCRATCH", "")


def strip_heredocs(cmd):
    out, delim, strip_tabs = [], None, False
    for line in cmd.split("\n"):
        if delim is not None:
            if (line.lstrip("\t") if strip_tabs else line) == delim:
                delim = None
            continue
        out.append(line)
        m = re.search(r"(?<!<)<<(?!<)(-?)\s*(?:\\?(\w+)|'([^']*)'|\"([^\"]*)\")", line)
        if m:
            strip_tabs = m.group(1) == "-"
            delim = next(g for g in m.groups()[1:] if g is not None)
    return "\n".join(out)


OPCHARS = "();<>|&"
ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")


def skip_parens(cmd, i, depth):
    """i is just past the opening parens; return index just past the match."""
    while i < len(cmd):
        if cmd[i] == "(":
            depth += 1
        elif cmd[i] == ")":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise ValueError("unbalanced")


def skip_braces(cmd, i):
    """i is just past `${`; return index just past the matching `}`."""
    depth, n = 1, len(cmd)
    while i < n:
        c = cmd[i]
        if c == "\\":
            i += 2
            continue
        if c in "'\"":
            j = i + 1
            while j < n and cmd[j] != c:
                j += 2 if (c == '"' and cmd[j] == "\\") else 1
            if j >= n:
                raise ValueError("unclosed quote in ${}")
            i = j + 1
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise ValueError("unbalanced ${")


def tokenize(cmd, starts=None):
    """Hand-written shell scanner -> [("w", unquoted_word) | ("o", operator)].

    Single quotes are literal (also mid-word); double quotes are opaque with
    backslash escapes (accepted gap: `$(... > f)` inside double quotes is not
    scanned); backslash outside quotes escapes one char; `$(( ))` and `(( ))`
    are opaque; `${ ... }` is opaque up to its matching brace; `$'...'` honours
    backslash escapes; backticks are scanned like `$( )`; a `#` starting a word
    is a comment. Raises ValueError when the
    input cannot be parsed (caller allows). When `starts` is a list, it receives
    the offset in `cmd` at which each returned token begins (same length as the result).
    """
    toks, buf, in_word, quoted = [], [], False, False
    bt_open = False
    i, n = 0, len(cmd)
    wstart = 0

    def push(tok, pos):
        toks.append(tok)
        if starts is not None:
            starts.append(pos)

    def end_word():
        nonlocal buf, in_word, quoted
        if in_word:
            push(("w", "".join(buf)), wstart)
        buf, in_word, quoted = [], False, False

    def at_cmd_start():
        if not toks:
            return True
        k, v = toks[-1]
        return k == "o" or v in CMD_PREV

    while i < n:
        c = cmd[i]
        if not in_word:
            wstart = i
        if c == "\\":
            if i + 1 >= n:
                raise ValueError("trailing backslash")
            if cmd[i + 1] != "\n":
                buf.append(cmd[i + 1])
                in_word = quoted = True
            i += 2
        elif c == "'":
            j = cmd.find("'", i + 1)
            if j < 0:
                raise ValueError("unclosed '")
            buf.append(cmd[i + 1:j])
            in_word = quoted = True
            i = j + 1
        elif c == '"':
            j = i + 1
            while j < n and cmd[j] != '"':
                j += 2 if cmd[j] == "\\" else 1
            if j >= n:
                raise ValueError('unclosed "')
            buf.append(cmd[i + 1:j])
            in_word = quoted = True
            i = j + 1
        elif c == "`":
            end_word()
            if bt_open:
                push(("o", ")"), i)
            else:
                push(("w", "$"), i)  # unresolvable if used as a target
                push(("o", "("), i)
            bt_open = not bt_open
            i += 1
        elif c == "$" and cmd.startswith("${", i):
            i = skip_braces(cmd, i + 2)
            buf.append("$")
            in_word = True
        elif c == "$" and cmd.startswith("$'", i):
            j = i + 2
            while j < n and cmd[j] != "'":
                j += 2 if cmd[j] == "\\" else 1
            if j >= n:
                raise ValueError("unclosed $'")
            buf.append(cmd[i + 2:j])
            in_word = quoted = True
            i = j + 1
        elif c == "$" and cmd.startswith("$((", i):
            i = skip_parens(cmd, i + 3, 2)
            buf.append("$")
            in_word = True
        elif c == "(" and not in_word and cmd.startswith("((", i) and at_cmd_start():
            s0 = i
            i = skip_parens(cmd, i + 2, 2)
            push(("w", "(())"), s0)
        elif c == "#" and not in_word:
            while i < n and cmd[i] != "\n":
                i += 1
        elif c in " \t":
            end_word()
            i += 1
        elif c == "\n":
            end_word()
            push(("o", ";"), i)
            i += 1
        elif c in OPCHARS:
            fd = in_word and not quoted and "".join(buf).isdigit() and c == ">"
            if fd:
                buf, in_word = [], False  # fd prefix like 2> belongs to the operator
            else:
                end_word()
            j = i
            if c == ">":
                j += 1
                if j < n and cmd[j] in ">&|":
                    j += 1
            elif c == "&" and cmd.startswith("&>>", i):
                j = i + 3
            elif c == "&" and cmd.startswith("&>", i):
                j = i + 2
            elif c in "&|":
                j += 1
                if j < n and cmd[j] in "&|" and not (c == "|" and cmd[j] == "|" and False):
                    j += 1
            elif c == "<":
                while j < n and cmd[j] in "<&>":
                    j += 1
            else:
                j += 1
            push(("o", cmd[i:j]), i)
            i = j
        else:
            buf.append(c)
            in_word = True
            i += 1
    end_word()
    if bt_open:
        raise ValueError("unclosed backtick")
    return toks


def is_op(tok):
    return bool(tok) and all(c in OPCHARS for c in tok)


def resolve(p):
    if p == "~" or p.startswith("~/"):
        p = HOME + p[1:]
    return p.replace("${HOME}", HOME).replace("$HOME", HOME)


def unresolvable(p):
    return "$" in p or "`" in p


def allowlisted(p):
    if p.startswith(HOME + "/.claude/") or p.startswith(HOME + "/.claude-personal/"):
        return True
    if fnmatch.fnmatchcase(p, "*/.claude/*"):
        return True
    if fnmatch.fnmatchcase(p, "*/.craft/runtime/*"):  # Craft Stack runtime folder
        return True
    if p.startswith(".craft/runtime/"):  # same folder, relative (p is normpath'd)
        return True
    return bool(SCRATCH) and p.startswith(SCRATCH + "/")


_CD = []


def _cmd_dirs():
    """The shared walker module, or None when it cannot be imported (then only
    literal targets are judged, as before)."""
    if not _CD:
        try:
            sys.dont_write_bytecode = True
            here = os.path.dirname(os.path.abspath(__file__))
            if here not in sys.path:
                sys.path.insert(0, here)
            import _cmd_dirs as mod
            mod.scan.HOME = HOME
            _CD.append(mod)
        except Exception:
            _CD.append(None)
            try:
                sys.stderr.write("delegate-gate: shared walker (_cmd_dirs.py) not found or not importable; "
                                 "judging literal write targets only\n")
            except Exception:
                pass
    return _CD[0]


def blocked_target(p):
    """Return p if writing it should be denied, else None."""
    p = resolve(p)
    if not p or p in SAFE or unresolvable(p):
        return None
    p = os.path.normpath(p)  # so ~/.claude/../x is not allowlisted
    if allowlisted(p):
        return None
    return p


def args_until_op(toks, i):
    out = []
    while i < len(toks) and toks[i][0] == "w":
        out.append(toks[i][1])
        i += 1
    return out


def is_cmd_word(toks, i):
    """True if toks[i] is in command position (skipping NAME=value prefixes)."""
    j = i - 1
    while j >= 0 and toks[j][0] == "w" and ASSIGN.match(toks[j][1]):
        j -= 1
    if j < 0:
        return True
    k, v = toks[j]
    return k == "o" or v in CMD_PREV


def inplace_targets(name, args):
    """Return (is_inplace, [file targets])."""
    opts_done = False
    inplace = False
    script_given = False
    pos = []
    j = 0
    while j < len(args):
        a = args[j]
        if not opts_done and a == "--":
            opts_done = True
        elif not opts_done and a.startswith("-") and a != "-":
            if name == "sed":
                if a.startswith("--"):
                    if a.startswith("--in-place"):
                        inplace = True
                    elif a in ("--expression", "--file"):
                        script_given = True
                        j += 1
                    elif a.startswith(("--expression=", "--file=")):
                        script_given = True
                else:
                    if re.match(r"^-[a-zA-Z]*i", a):
                        inplace = True
                    if a in ("-e", "-f"):
                        script_given = True
                        j += 1
            elif name == "perl":
                if re.match(r"^-[a-zA-Z0-9]*i", a):
                    inplace = True
                if re.match(r"^-[a-zA-Z]*e$", a):
                    script_given = True
                    j += 1
            elif name in ("awk", "gawk"):
                if a == "-i" and j + 1 < len(args) and args[j + 1] == "inplace":
                    inplace = True
                    j += 1
                elif a == "-iinplace":
                    inplace = True
                elif a in ("-f", "-v"):
                    if a == "-f":
                        script_given = True
                    j += 1
        else:
            pos.append(a)
        j += 1
    if not script_given and pos:
        pos = pos[1:]
    return inplace, pos


def find_write(cmd):
    toks = tokenize(strip_heredocs(cmd))
    cache = {}

    def blocked(p, i):
        """blocked_target(p), with a variable written as the target replaced by
        a value certain to have run before token i (else it stays unjudged)."""
        q = resolve(p)
        if unresolvable(q) and "$" in q and "((" not in cmd and len(toks) <= 3000:
            mod = _cmd_dirs()
            if mod is None:
                return None
            try:
                if i not in cache:
                    cache[i] = mod.certain_env(toks, i)
                q = mod.subst(q, cache[i])
            except Exception:
                return None
            if unresolvable(q):
                return None
        return blocked_target(q)

    i = 0
    while i < len(toks):
        kind, t = toks[i]
        nxt = toks[i + 1] if i + 1 < len(toks) and toks[i + 1][0] == "w" else None
        if kind == "o":
            if t in REDIR and nxt:
                hit = blocked(nxt[1], i)
                if hit:
                    return hit
            elif t == ">&" and nxt and not re.fullmatch(r"\d+-?|-", nxt[1]):
                hit = blocked(nxt[1], i)  # `>&file` writes; `>&2`, `>&-` are fds
                if hit:
                    return hit
            i += 1
            continue
        if t == "[[" and is_cmd_word(toks, i):  # conditional expression: opaque
            while i < len(toks) and toks[i] != ("w", "]]"):
                i += 1
            continue
        if is_cmd_word(toks, i):
            name = os.path.basename(t)
            args = args_until_op(toks, i + 1)
            if name == "tee":
                for a in args:
                    if a.startswith("-"):
                        continue
                    hit = blocked(a, i)
                    if hit:
                        return hit
            elif name in ("sed", "perl", "awk", "gawk"):
                inplace, targets = inplace_targets(name, args)
                if inplace:
                    if not targets:
                        return "(in-place edit)"
                    for tg in targets:
                        hit = blocked(tg, i)
                        if hit:
                            return hit
        i += 1
    return None


BODYISH = re.compile(r"\b(?:bash|sh|zsh|dash|ksh|eval|env)\b")


def line_bodies(mod, cmd):
    """(text, dir) of every followed command body. A line over the analysis budget is not
    traced; its bodies come from the one-pass walker instead, so none is skipped."""
    try:
        return mod.trace(cmd, None, HOME, strict=True)[1]
    except mod.Budget:
        found = []
        todo = [(cmd, 0)]
        while todo:
            text, depth = todo.pop()
            for e in mod.cheap_gates(text):
                if e["kind"] == "body":
                    found.append((e["text"], None))
                    if depth < 2:
                        todo.append((e["text"], depth + 1))
        return found
    except Exception:
        return []


def find_write_in_bodies(cmd):
    """First blocked target inside a followed command body, else None."""
    if not BODYISH.search(cmd):
        return None
    mod = _cmd_dirs()
    if mod is None:
        return None
    for text, _dir in line_bodies(mod, cmd):
        try:
            hit = find_write(text)
        except Exception:
            continue  # a body that cannot be scanned is allowed
        if hit:
            return hit
    return None


def read_command():
    """The command: stdin when the shell gate sets CMD_STDIN (the system limits the length of one environment string)."""
    if os.environ.get("CMD_STDIN") == "1":
        return os.fsdecode(sys.stdin.buffer.read())
    return os.environ.get("CMD", "")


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
    cmd = read_command()
    arm_deadline(lambda: True, "(command too large to analyse)\n")
    try:
        hit = find_write(cmd)
    except Exception:
        return  # cannot parse: allow
    if not hit:
        hit = find_write_in_bodies(cmd)
    if hit:
        print(hit)


if __name__ == "__main__":
    main()
