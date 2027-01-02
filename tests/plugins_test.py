"""The DFWSC and Craft Brain skills ship as per-repository plugins, not as global skills."""
import json
import re
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLAUDE = ROOT / "ai-code-agents/claude"
PLUGINS = CLAUDE / "plugins"
SKILLS = {
    "dfwsc": {
        "context", "converge", "design", "diagnose", "frontend", "greenlight", "impact", "issues", "local-ci",
        "preflight", "prototype", "recap", "resolve-conflicts", "resume", "review", "review-fixes", "ship", "verify",
        "wrap",
    },
    "craft-brain": {"brain-locate", "brain-story-split", "brain-task-sync"},
}
COMMANDS = {"dfwsc": set(), "craft-brain": {"standup-brief"}}


class PluginsTest(unittest.TestCase):
    def test_global_folders_hold_no_scoped_skill_or_command(self):
        scoped = [p.name for p in (CLAUDE / "skills").iterdir() if p.name.startswith(("dfwsc-", "brain-"))]
        self.assertEqual(scoped, [])
        self.assertFalse((CLAUDE / "commands/standup-brief.md").exists())

    def test_marketplace_lists_both_plugins(self):
        market = json.loads((ROOT / ".claude-plugin/marketplace.json").read_text())
        sources = {p["name"]: (ROOT / p["source"]).resolve() for p in market["plugins"]}
        self.assertEqual(sources, {name: PLUGINS / name for name in SKILLS})
        for name, folder in sources.items():
            manifest = json.loads((folder / ".claude-plugin/plugin.json").read_text())
            self.assertEqual(manifest["name"], name)
            self.assertIs(manifest["defaultEnabled"], False, name)  # off until a repository enables it

    def test_each_plugin_lists_its_skills_and_commands(self):
        for name, skills in SKILLS.items():
            folder = PLUGINS / name
            self.assertEqual({p.parent.name for p in folder.glob("skills/*/SKILL.md")}, skills, name)
            self.assertEqual({p.stem for p in folder.glob("commands/*.md")}, COMMANDS[name], name)

    def test_every_plugin_skill_name_matches_its_folder(self):
        found = list(PLUGINS.glob("*/skills/*/SKILL.md"))
        self.assertTrue(found)
        for path in found:
            match = re.search(r"(?m)^name: *(\S+)$", path.read_text())
            self.assertEqual(match and match[1], path.parent.name, path)

    def test_plugins_hold_no_link_out_of_their_folder(self):
        # Claude Code refuses or skips such a link, so the component would silently not load.
        for name in SKILLS:
            folder = PLUGINS / name
            for path in folder.rglob("*"):
                if path.is_symlink():
                    self.assertIn(folder.resolve(), path.resolve().parents, path)

    def test_no_claude_file_points_at_the_old_global_paths(self):
        old = re.compile(r"~/\.claude/skills/(?:brain-|dfwsc-)|\.\./skills/brain-")
        for path in CLAUDE.rglob("*"):
            if path.is_file() and "__pycache__" not in path.parts:
                self.assertIsNone(old.search(path.read_text(errors="replace")), path)

    def test_dfwsc_skills_match_the_stack_install(self):
        result = subprocess.run(
            [sys.executable, "-B", str(PLUGINS / "sync-dfwsc-skills.py"), "--check"],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_other_hosts_links_still_resolve(self):
        links = [p for host in ("omp", "opencode") for p in (ROOT / "ai-code-agents" / host / "skills").iterdir()
                 if p.name.startswith(("dfwsc-", "brain-"))]
        self.assertTrue(links)
        for path in links:
            self.assertTrue((path / "SKILL.md").is_file(), path)
        self.assertTrue((ROOT / "ai-code-agents/opencode/skills/brain-task-sync/brain-task.sh").is_file())


if __name__ == "__main__":
    unittest.main()
