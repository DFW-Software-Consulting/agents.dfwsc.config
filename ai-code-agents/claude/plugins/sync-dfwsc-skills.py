#!/usr/bin/env python3
"""Rebuild the dfwsc plugin's skills from this repository's DFWSC Stack install.

The source is .claude/skills/dfwsc-<name>/, which DFWSC Stack owns: never edit it
here. Each copy drops the dfwsc- prefix and refers to the other skills as
dfwsc:<name>. A plugin cannot link to files outside its own folder, so these are
real files. Run this after a DFWSC Stack update:

    python3 ai-code-agents/claude/plugins/sync-dfwsc-skills.py          # rewrite
    python3 ai-code-agents/claude/plugins/sync-dfwsc-skills.py --check  # compare only
"""
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / ".claude/skills"
TARGET = ROOT / "ai-code-agents/claude/plugins/dfwsc/skills"
NAMES = (
    "context", "converge", "design", "diagnose", "frontend", "greenlight", "impact", "issues", "local-ci",
    "preflight", "prototype", "recap", "resolve-conflicts", "resume", "review", "review-fixes", "ship", "verify",
    "wrap",
)
ALT = "|".join(sorted(NAMES, key=len, reverse=True))


def rewrite(text):
    text = re.sub(rf"(?m)^name: dfwsc-({ALT})$", r"name: \1", text)
    # A path into a sibling skill, then the slash form, then a plain mention.
    # "<!-- dfwsc-review -->" marks the pull request comment and stays as it is.
    text = re.sub(rf"(?<![\w./-])dfwsc-({ALT})/", r"${CLAUDE_PLUGIN_ROOT}/skills/\1/", text)
    text = re.sub(rf"/dfwsc/({ALT})(?![\w-])", r"/dfwsc:\1", text)
    return re.sub(rf"(?<![\w./-])(?<!<!-- )dfwsc-({ALT})(?![\w-])", r"dfwsc:\1", text)


def expected():
    files = {}
    for name in NAMES:
        folder = SOURCE / f"dfwsc-{name}"
        if not (folder / "SKILL.md").is_file():
            sys.exit(f"missing source skill: {folder}")
        for path in sorted(folder.rglob("*")):
            if path.is_file():
                data = path.read_bytes()
                if path.suffix == ".md":
                    data = rewrite(data.decode("utf-8")).encode("utf-8")
                files[Path(name) / path.relative_to(folder)] = data
    return files


def main():
    want = expected()
    have = {p.relative_to(TARGET): p.read_bytes() for p in TARGET.rglob("*") if p.is_file()}
    differing = sorted(str(p) for p in want.keys() | have.keys() if want.get(p) != have.get(p))
    if sys.argv[1:] == ["--check"]:
        if differing:
            print("dfwsc plugin skills differ from .claude/skills: " + ", ".join(differing))
            return 1
        return 0
    if sys.argv[1:]:
        sys.exit("usage: sync-dfwsc-skills.py [--check]")
    shutil.rmtree(TARGET, ignore_errors=True)
    for rel, data in want.items():
        (TARGET / rel).parent.mkdir(parents=True, exist_ok=True)
        (TARGET / rel).write_bytes(data)
    print(f"wrote {len(want)} files for {len(NAMES)} skills")
    return 0


if __name__ == "__main__":
    sys.exit(main())
