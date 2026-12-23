#!/usr/bin/env python3
"""Shared definition of check detection and the check stamp.

Used by run-checks.sh (writes the stamp) and, later, by a gate that only reads
it. Standard library only.

Stamp: <git_dir>/claude-checks/<full head sha>.json, where git_dir is the
worktree's own git dir, so the stamp lives inside .git and is never committed.

CLI (for tests and scripts):
  _checks_stamp.py detect <repo_root> [--build]    one command per line
  _checks_stamp.py path <git_dir> <head>           stamp path
  _checks_stamp.py valid <git_dir> <head> <repo_root> [--build]
                                                   exit 0 if the stamp is valid
"""
import json
import os
import re
import subprocess
import sys
import tempfile

VERSION = 1


class DetectionError(Exception):
    """Detection could not decide what the checks are (not the same as none)."""


_NONE_RE = re.compile(r"^none\s*(#.*)?$", re.IGNORECASE)


def _read_lines(path):
    try:
        with open(path, "rb") as fh:
            text = fh.read().decode("utf-8").lstrip("\ufeff")
    except (OSError, UnicodeDecodeError) as e:
        raise DetectionError(f".claude/git-checks cannot be read: {e}")
    out = []
    for line in text.splitlines():
        s = line.strip()
        if s and not s.startswith("#"):
            out.append(s)
    if not out:
        raise DetectionError(
            ".claude/git-checks has no commands; add commands, or make its only "
            "non-comment line the word 'none' to opt out of checks"
        )
    nones = [ln for ln in out if _NONE_RE.match(ln)]
    if nones:
        if len(nones) != len(out):
            raise DetectionError(
                ".claude/git-checks: 'none' cannot be combined with commands"
            )
        return []
    return out


def _package_manager(root):
    if os.path.exists(os.path.join(root, "pnpm-lock.yaml")):
        return "pnpm"
    if os.path.exists(os.path.join(root, "yarn.lock")):
        return "yarn"
    if os.path.exists(os.path.join(root, "bun.lockb")) or os.path.exists(
        os.path.join(root, "bun.lock")
    ):
        return "bun"
    return "npm"


def _git_lines(cwd, *args):
    env = {k: v for k, v in os.environ.items()
           if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR")}
    try:
        p = subprocess.run(
            ["git", "-C", cwd, *args], stdin=subprocess.DEVNULL, env=env,
            capture_output=True, text=True, errors="replace",
        )
    except OSError:
        return None
    return p.stdout.splitlines() if p.returncode == 0 else None


def main_checkout(repo_root):
    """The main checkout of the linked worktree at repo_root, or None when
    repo_root is not the top of a linked worktree or there is no main checkout
    (bare repo, separate git dir)."""
    if not os.path.isfile(os.path.join(repo_root, ".git")):
        return None  # only linked worktrees and submodules have a .git file
    dirs = _git_lines(repo_root, "rev-parse", "--show-toplevel",
                      "--git-dir", "--git-common-dir")
    if not dirs or len(dirs) != 3:
        return None
    top, git_dir, common = (os.path.realpath(os.path.join(repo_root, d)) for d in dirs)
    if top != os.path.realpath(repo_root) or git_dir == common:
        return None  # a subdirectory, or a submodule's own checkout
    if os.path.basename(common) == ".git":
        main = os.path.dirname(common)
    else:  # a submodule's git dir names its checkout in core.worktree
        configured = _git_lines(common, "config", "--file",
                                os.path.join(common, "config"), "core.worktree")
        if not configured:
            return None
        main = os.path.realpath(os.path.join(common, configured[0]))
    if not os.path.isdir(main):
        return None
    found = _git_lines(main, "rev-parse", "--is-inside-work-tree", "--git-dir")
    if not found or found[0] != "true":
        return None
    if os.path.realpath(os.path.join(main, found[1])) != common:
        return None
    return main


def _check_list_was_tracked(repo_root):
    try:
        p = subprocess.run(
            ["git", "-C", repo_root, "log", "-1", "--format=%H", "--",
             ".claude/git-checks"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True,
        )
    except OSError:
        return False
    return p.returncode == 0 and bool(p.stdout.strip())


def detect_commands(repo_root, build=False):
    explicit = os.path.join(repo_root, ".claude", "git-checks")
    if not os.path.lexists(explicit) and not _check_list_was_tracked(repo_root):
        # A linked worktree never gets an untracked or excluded file.
        main = main_checkout(repo_root)
        if main:
            explicit = os.path.join(main, ".claude", "git-checks")
            try:
                os.lstat(explicit)
            except (FileNotFoundError, NotADirectoryError):
                pass
            except OSError as e:  # cannot tell is not the same as no file
                raise DetectionError(f".claude/git-checks cannot be read: {e}")
    if os.path.lexists(explicit):
        if not os.path.isfile(explicit):
            raise DetectionError(
                ".claude/git-checks exists but is not a readable regular file"
            )
        return _read_lines(explicit)
    pkg = os.path.join(repo_root, "package.json")
    if not os.path.isfile(pkg):
        return []
    try:
        with open(pkg, "rb") as fh:
            data = json.loads(fh.read().decode("utf-8"))
    except (OSError, ValueError) as e:
        raise DetectionError(f"package.json cannot be read: {e}")
    if not isinstance(data, dict):
        raise DetectionError("package.json is not a JSON object")
    scripts = data.get("scripts", {})
    if not isinstance(scripts, dict):
        raise DetectionError("package.json scripts is not an object")
    pm = _package_manager(repo_root)
    names = []
    for n in ("typecheck", "type-check"):
        if n in scripts:
            names.append(n)
            break
    if "lint" in scripts:
        names.append("lint")
    test = scripts.get("test")
    if "test" in scripts and not (
        isinstance(test, str) and "no test specified" in test
    ):
        names.append("test")
    if build and "build" in scripts:
        names.append("build")
    return [f"{pm} run {n}" for n in names]


def stamp_path(git_dir, head):
    return os.path.join(git_dir, "claude-checks", f"{head}.json")


def read_stamp(path):
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("version") != VERSION:
        return None
    return data


def stamp_valid(stamp, head, detected_now, tree=None):
    if not isinstance(stamp, dict) or stamp.get("head") != head:
        return False
    if tree is not None and stamp.get("tree") != tree:
        return False
    status = stamp.get("status")
    detected = stamp.get("detected")
    results = stamp.get("results")
    if status not in ("passed", "none_detected"):
        return False
    if not isinstance(detected, list) or not isinstance(results, list):
        return False
    if not all(isinstance(c, str) for c in detected):
        return False
    if len(results) != len(detected):
        return False
    for cmd, r in zip(detected, results):
        if not isinstance(r, dict) or r.get("cmd") != cmd:
            return False
        e = r.get("exit")
        if isinstance(e, bool) or not isinstance(e, int) or e != 0:
            return False
    if status == "passed" and not detected:
        return False
    if status == "none_detected" and detected:
        return False
    return all(c in detected for c in detected_now)


def write_stamp(path, stamp):
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".stamp-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(stamp, fh, indent=2)
            fh.write("\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def main(argv):
    if len(argv) >= 3 and argv[1] == "detect":
        try:
            cmds = detect_commands(argv[2], "--build" in argv[3:])
        except DetectionError as e:
            print(f"error: {e}", file=sys.stderr)
            return 2
        for c in cmds:
            print(c)
        return 0
    if len(argv) >= 4 and argv[1] == "path":
        print(stamp_path(argv[2], argv[3]))
        return 0
    if len(argv) >= 5 and argv[1] == "valid":
        git_dir, head, root = argv[2:5]
        stamp = read_stamp(stamp_path(git_dir, head))
        try:
            now = detect_commands(root, "--build" in argv[5:])
        except DetectionError:
            return 1
        return 0 if stamp_valid(stamp, head, now) else 1
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
