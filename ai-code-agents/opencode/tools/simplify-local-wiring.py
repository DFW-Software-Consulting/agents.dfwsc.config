#!/usr/bin/env python3
"""Remove only known legacy OpenCode shell wiring; never read credentials."""
import os
from pathlib import Path
import re
import shutil
import tempfile


def simplify(text):
    patterns = [
        r"(?m)^# >>> agents\.dfwsc\.config opencode mixed profile >>>\n[\s\S]*?^# <<< agents\.dfwsc\.config opencode mixed profile <<<\n?",
        r"(?m)^# opencode MCP toggles[^\n]*\n[\s\S]*?(?=^# opencode-free mode)",
        r"(?m)^# opencode-free mode[^\n]*\n[\s\S]*?(?=^# opencode-free —)",
        r"(?m)^# opencode-free —[^\n]*\n[\s\S]*?^opencode-free\(\) \{\n[\s\S]*?^\}\n?",
        r'(?m)^# Always use the personal Claude account for OpenCode\nopencode\(\) \{\n  CLAUDE_CONFIG_DIR="\$HOME/\.claude-personal" command opencode "\$@"\n\}\n?',
    ]
    for pattern in patterns:
        text = re.sub(pattern, "", text)
    # Do not silently leave an unknown wrapper taking precedence over the binary.
    if re.search(r"(?m)^\s*(?:function\s+opencode\b|opencode\s*\(\)|alias\s+opencode=)", text):
        raise RuntimeError("Unknown opencode wrapper; remove it manually before rerunning setup")
    return text


def main():
    home = Path.home()
    zshrc = home / ".zshrc"
    if zshrc.exists():
        text = zshrc.read_text()
        updated = simplify(text)
        if updated != text:
            fd, backup = tempfile.mkstemp(prefix=".zshrc.opencode-backup.", dir=home)
            os.close(fd)
            shutil.copyfile(zshrc, backup)
            os.chmod(backup, 0o600)
            # Preserve the original file's permissions and any symlink.
            zshrc.write_text(updated)
            print(f"Removed legacy OpenCode shell wiring; backup: {backup}")
    for name in ("opencode-codex", "opencode-go", "opencode-claude"):
        path = home / ".local/bin" / name
        if path.is_symlink() and str(path.resolve()).endswith(
            "/ai-code-agents/opencode/tools/model-profile.sh"
        ):
            path.unlink()
            print(f"Removed retired launcher link: {path}")


if __name__ == "__main__":
    main()
