#!/usr/bin/env python3
"""Helper for delegate-gate.sh: print the first test, lint, typecheck or build
command in a Bash command, or nothing. Any parse problem prints nothing (allow).

The main session does not run these itself: their output is long and noisy and
belongs in a cheap subagent (the `check` agent on haiku). The command line is
read with the quote-aware tokenizer of _bash-write-check.py (the same one the
write check and _git-cmd-scan.py use) and the shared walker _cmd_dirs.py for
`bash -c`, `sh -c`, `eval` and `env -S` bodies (three deep); there is no second
parser. Only a word in command position counts (after `;`, `&&`, `|`, `then`,
`do`, NAME=value prefixes and wrappers such as env, time, timeout, nice, sudo,
xargs), so the same words as data (`grep -r "npm test"`, `echo "npm run build"`,
`git commit -m "fix npm test"`, `cat package.json`, here-document text) pass.

Recognised: npm/pnpm/yarn/bun test and run scripts named (or starting with)
test, build, lint, typecheck, type-check, e2e (any suffix after - _ . :), check and
format:check (colon suffix only; test-data, test-fixtures, test-env are data), also through
npx, pnpm exec/dlx, yarn, bunx, bun x and npm exec; vitest, jest, playwright
test, cypress run, tsc, eslint, biome check|lint|ci, prettier --check, next
build, vite build, turbo run <such script>|build|test; node --test; pytest,
python -m pytest|unittest|mypy, ruff check, mypy; cargo test|build|check|clippy;
go test|build|vet; make/just with such a target; uv run and poetry run as wrappers; docker build, buildx build,
compose build; dbt run|build|test; run-checks.sh and run-tests.sh by any path
(also as `bash path/run-checks.sh`).

Allowed on purpose: `bash -n script` (syntax only); --help, -h, --version, -V queries; `command -v tsc`; dev
servers, installs and other scripts; every craft-stack controller command (it is
bound to the main conversation and matches nothing here).
Limits: a command inside double quotes or `$( )` in double quotes is opaque; a
command word built from an expansion is not seen; an unknown option that takes a
value before the subcommand can hide it (fail open); a script name that merely
resembles these (`npm run verify`) is not recognised; a missing _cmd_dirs.py
means bodies are not scanned.

Env: CMD (the command), GATE_HOME.
"""
import importlib.util
import os
import re
import sys

sys.dont_write_bytecode = True
_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_bash_write_check", os.path.join(_here, "_bash-write-check.py"))
bwc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bwc)

# test/build/lint/typecheck/e2e take any separator suffix (test:unit, build-prod,
# lint-staged); check only a colon suffix (check:types), so check-env and
# check-updates pass; test-data, test-fixtures and test-env are data targets.
SCRIPT = re.compile(r"(?:test(?![-_.](?:data|fixtures?|env)$)|build|lint|typecheck|type-check|e2e)(?:[:\-_.].*)?$"
                    r"|check(?::.*)?$|format:check(?::.*)?$")
HELP = {"--help", "-h", "--version", "-V"}

WRAPPERS = {"env", "time", "command", "builtin", "exec", "nohup", "setsid", "sudo",
            "doas", "nice", "ionice", "timeout", "stdbuf", "xargs", "chrt", "unbuffer"}
WRAP_VAL = {
    "env": {"-u", "--unset", "-C", "--chdir"},
    "time": {"-f", "--format", "-o", "--output"},
    "sudo": {"-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U", "-R"},
    "doas": {"-u", "-C"},
    "nice": {"-n", "--adjustment"},
    "ionice": {"-c", "-n", "-p", "-P", "-u"},
    "timeout": {"-k", "-s", "--kill-after", "--signal"},
    "stdbuf": {"-i", "-o", "-e"},
    "xargs": {"-n", "-I", "-P", "-L", "-d", "-E", "-s", "-a"},
    "chrt": {"-p"},
}
NPM_VAL = {"--prefix", "-C", "--dir", "--filter", "-F", "--cwd", "--workspace",
           "--config", "--registry", "--userconfig", "--loglevel", "--reporter"}
NPX_VAL = {"-p", "--package", "--registry", "-c", "--call", "--cache"}
DOCKER_VAL = {"-H", "--host", "--context", "-c", "--config", "-l", "--log-level",
              "-f", "--file", "-p", "--project-name", "--profile", "--env-file",
              "--project-directory"}


def positionals(args, valopts, stop_dd=True):
    """[(word, index)] of the non-option words; options in valopts take the next
    word (unless written --opt=value). `--` ends the list (stop_dd) or is skipped."""
    out, j = [], 0
    while j < len(args):
        a = args[j]
        if a == "--":
            if stop_dd:
                break
        elif a.startswith("-") and len(a) > 1:
            if "=" not in a and a in valopts:
                j += 1
        else:
            out.append((a, j))
        j += 1
    return out


def words(pos):
    return [w for w, _ in pos]


def npm_family(name, args):
    val = set(NPM_VAL)
    if name == "npm":
        val.add("-w")
    pos = positionals(args, val)
    if not pos:
        return False
    sub, idx = pos[0]
    if sub in ("test", "t", "tst"):
        return True
    if sub in ("run", "run-script", "rum", "urun"):
        if len(pos) > 1:
            if SCRIPT.match(pos[1][0]):
                return True
            if name != "npm":
                return classify(args[pos[1][1]:])
        return False
    if sub in ("exec", "x", "dlx"):
        rest = positionals(args[idx + 1:], NPX_VAL, stop_dd=False)
        return bool(rest) and classify(args[idx + 1 + rest[0][1]:])
    if name == "npm":
        return False
    if name == "yarn" and sub == "workspace":
        return len(pos) > 2 and bool(SCRIPT.match(pos[2][0]))
    if SCRIPT.match(sub):
        return True
    return classify(args[idx:])


def npx_like(args):
    rest = positionals(args, NPX_VAL, stop_dd=False)
    return bool(rest) and classify(args[rest[0][1]:])


def docker(name, args):
    pos = words(positionals(args, DOCKER_VAL))
    if not pos:
        return False
    if name == "docker-compose":
        return pos[0] == "build"
    if pos[0] == "build":
        return True
    if pos[0] == "buildx":
        return len(pos) > 1 and pos[1] in ("build", "bake", "b")
    if pos[0] in ("image", "builder", "compose"):
        return len(pos) > 1 and pos[1] == "build"
    return False


def make_like(name, args):
    if name == "make":
        val = {"-C", "-f", "-I", "-o", "-W", "--directory", "--file", "--include-dir"}
    else:
        val = {"--justfile", "-f", "--working-directory", "-d", "--set", "--shell", "--chooser"}
    out, j = [], 0
    while j < len(args):
        a = args[j]
        if a.startswith("-") and len(a) > 1:
            if "=" not in a and a in val:
                j += 1
            elif a == "-j" and j + 1 < len(args) and args[j + 1].isdigit():
                j += 1
        elif "=" not in a:
            out.append(a)
        j += 1
    return any(SCRIPT.match(t) for t in out)


def python_m(args):
    j = 0
    while j < len(args):
        a = args[j]
        if a == "-m" and j + 1 < len(args):
            return args[j + 1] in ("pytest", "unittest", "mypy", "py.test")
        if not a.startswith("-"):
            return False
        if a in ("-X", "-W", "-Q"):
            j += 1
        j += 1
    return False


def node_test(args):
    for a in args:
        if a == "--test":
            return True
        if not a.startswith("-"):
            return False
    return False


def strip_wrappers(w):
    """Drop NAME=value prefixes and wrapper commands (env, time, timeout, nice,
    sudo, xargs, ...) with their options; None when `command -v` or nothing is left."""
    for _ in range(12):
        while w and bwc.ASSIGN.match(w[0]):
            w = w[1:]
        if not w:
            return None
        name = os.path.basename(w[0])
        if name in ("uv", "poetry"):
            if w[1:2] != ["run"]:
                return w
            val = {"--with", "--python", "-p", "--project", "--directory", "--extra",
                   "--group", "--env-file", "--with-requirements", "--only-group"}
            j = 2
            while j < len(w) and w[j].startswith("-") and len(w[j]) > 1:
                j += 2 if ("=" not in w[j] and w[j] in val) else 1
            w = w[j:]
            continue
        if name not in WRAPPERS:
            return w
        rest = w[1:]
        if name == "command" and rest[:1] in (["-v"], ["-V"]):
            return None
        val, j = WRAP_VAL.get(name, set()), 0
        while j < len(rest):
            a = rest[j]
            if name == "env" and bwc.ASSIGN.match(a):
                j += 1
                continue
            if a == "--":
                j += 1
                break
            if not (a.startswith("-") and len(a) > 1) and not (name == "nice" and a.lstrip("+-").isdigit()):
                break
            if "=" not in a and a in val:
                j += 1
            j += 1
        rest = rest[j:]
        if name == "timeout" and rest:
            rest = rest[1:]  # the duration
        w = rest
    return None


def classify(cmdwords):
    """True when the command (words, command name first) is a check or build."""
    w = strip_wrappers(list(cmdwords))
    if not w:
        return False
    name, args = os.path.basename(w[0]), w[1:]
    if name in ("run-checks.sh", "run-tests.sh"):
        return True
    if any(a in HELP for a in args) or args == ["-v"]:
        return False
    if name in ("npm", "pnpm", "yarn", "bun"):
        if name == "bun" and args[:1] == ["x"]:
            return npx_like(args[1:])
        return npm_family(name, args)
    if name in ("npx", "bunx", "pnpx"):
        return npx_like(args)
    if name in ("vitest", "jest", "tsc", "eslint", "pytest", "py.test", "mypy"):
        return True
    first = (words(positionals(args, set())) or [""])[0]
    if name == "playwright":
        return first == "test"
    if name == "cypress":
        return first == "run"
    if name == "biome":
        return first in ("check", "lint", "ci")
    if name == "prettier":
        return "--check" in args or "-c" in args
    if name in ("next", "vite"):
        return first == "build"
    if name == "turbo":
        pos = words(positionals(args, {"--filter", "-F", "--cwd", "--env-mode", "--token", "--team"}))
        if not pos:
            return False
        if pos[0] == "run":
            return len(pos) > 1 and bool(SCRIPT.match(pos[1]))
        return bool(SCRIPT.match(pos[0]))
    if name == "node":
        return node_test(args)
    if re.fullmatch(r"python[0-9.]*", name):
        return python_m(args)
    if name == "ruff":
        return first == "check"
    if name == "cargo":
        pos = words(positionals([a for a in args if not a.startswith("+")],
                                {"--manifest-path", "-C", "--config", "-Z", "--color"}))
        return bool(pos) and pos[0] in ("test", "t", "build", "b", "check", "c", "clippy", "nextest")
    if name == "go":
        pos = words(positionals(args, {"-C"}))
        return bool(pos) and pos[0] in ("test", "build", "vet")
    if name in ("make", "just", "gmake"):
        return make_like("make" if name == "gmake" else name, args)
    if name in ("docker", "docker-compose", "podman"):
        return docker(name, args)
    if name == "dbt":
        pos = words(positionals(args, {"--profiles-dir", "--project-dir", "--target", "-t", "--profile"}))
        return bool(pos) and pos[0] in ("run", "build", "test")
    if name in ("bash", "sh", "zsh", "dash", "ksh", "source", "."):
        for a in args:  # `bash -n script` only checks the syntax
            if not a.startswith("-"):
                break
            if not a.startswith("--") and "n" in a[1:]:
                return False
        pos = words(positionals(args, set()))
        return bool(pos) and os.path.basename(pos[0]) in ("run-checks.sh", "run-tests.sh")
    return False


def find_check(cmd):
    toks = bwc.tokenize(bwc.strip_heredocs(cmd))
    i = 0
    while i < len(toks):
        kind, t = toks[i]
        if kind == "w" and t == "[[" and bwc.is_cmd_word(toks, i):
            while i < len(toks) and toks[i] != ("w", "]]"):
                i += 1
            continue
        if kind == "w" and bwc.is_cmd_word(toks, i):
            w = [t] + bwc.args_until_op(toks, i + 1)
            if classify(w):
                return " ".join(w[:6])
        i += 1
    return None


def find_check_in_bodies(cmd):
    """First check command inside a followed `bash -c`/`eval`/`env -S` body."""
    if not bwc.BODYISH.search(cmd):
        return None
    mod = bwc._cmd_dirs()
    if mod is None:
        return None
    for text, _dir in bwc.line_bodies(mod, cmd):
        try:
            hit = find_check(text)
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
        hit = find_check(cmd)
        if not hit:
            hit = find_check_in_bodies(cmd)
    except Exception:
        return  # cannot parse: allow
    if hit:
        print(hit)


if __name__ == "__main__":
    main()
