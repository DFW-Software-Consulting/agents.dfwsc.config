"""Exercise shell cleanup and setup without reading real machine credentials."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import re

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "wiring", ROOT / "ai-code-agents/opencode/tools/simplify-local-wiring.py"
)
WIRING = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WIRING)


class WiringTests(unittest.TestCase):
    def test_known_wrappers_removed_without_changing_other_configuration(self):
        before = (
            "alias personal='CLAUDE_CONFIG_DIR=~/.claude-personal claude'\n"
            "# >>> agents.dfwsc.config opencode mixed profile >>>\n"
            '_OC_MODEL_PROFILE="old"\nopencode() {\n  "$_OC_MODEL_PROFILE" mixed "$@"\n}\n'
            "# <<< agents.dfwsc.config opencode mixed profile <<<\n"
            "# Always use the personal Claude account for OpenCode\n"
            'opencode() {\n  CLAUDE_CONFIG_DIR="$HOME/.claude-personal" command opencode "$@"\n}\n'
            '[ -f "$HOME/.secrets" ] && source "$HOME/.secrets"\n'
        )
        result = WIRING.simplify(before)
        self.assertNotIn("opencode()", result)
        self.assertIn("alias personal=", result)
        self.assertIn('source "$HOME/.secrets"', result)
        self.assertEqual(result, WIRING.simplify(result))

    def test_unknown_wrapper_is_refused(self):
        for text in ["opencode() { custom; }\n", "function opencode { custom; }\n", "alias opencode=custom\n"]:
            with self.assertRaises(RuntimeError):
                WIRING.simplify(text)

    def test_setup_links_one_checkout_and_preserves_claude(self):
        with tempfile.TemporaryDirectory() as home:
            env = {**os.environ, "HOME": home, "SETUP_SKIP_NPM": "1"}
            root = Path(home)
            personal = root / ".claude-personal"
            personal.mkdir()
            auth = personal / "settings.json"
            auth.write_text('{"personal":"keep"}\n')
            for _ in range(2):
                result = subprocess.run(
                    ["bash", str(ROOT / "setup-agent-configs.sh"), "opencode"],
                    env=env, capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
            for name, source in {
                "opencode.json": "global.opencode.json", "AGENTS.md": "AGENTS.md",
                "cli.json": "cli.json", "agents": "agents", "commands": "commands",
                "skills": "skills", "plugins": "plugins",
            }.items():
                self.assertEqual(
                    (root / ".config/opencode" / name).resolve(),
                    ROOT / "ai-code-agents/opencode" / source,
                )
            self.assertEqual(auth.read_text(), '{"personal":"keep"}\n')
            self.assertFalse((root / ".zshrc").exists())
            self.assertFalse((root / ".local/bin/opencode-go").exists())

    def test_custom_global_instructions_are_refused(self):
        with tempfile.TemporaryDirectory() as home:
            config = Path(home) / ".config/opencode"
            config.mkdir(parents=True)
            instructions = config / "AGENTS.md"
            instructions.write_text("personal instructions\n")
            result = subprocess.run(
                ["bash", str(ROOT / "setup-agent-configs.sh"), "opencode"],
                env={**os.environ, "HOME": home, "SETUP_SKIP_NPM": "1"},
                capture_output=True, text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(instructions.read_text(), "personal instructions\n")

    def test_omp_links_dfwsc_skills_and_hook_assets(self):
        with tempfile.TemporaryDirectory() as home:
            result = subprocess.run(
                ["bash", str(ROOT / "setup-agent-configs.sh"), "omp"],
                env={**os.environ, "HOME": home, "PATH": "/usr/bin:/bin"},
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            agent = Path(home) / ".omp/agent"
            self.assertEqual((agent / "skills").resolve(), ROOT / "ai-code-agents/omp/skills")
            self.assertEqual((agent / "skills/dfwsc-design").resolve(), ROOT / ".claude/skills/dfwsc-design")
            self.assertFalse((agent / "skills/dfwsc-verify").exists())
            self.assertFalse((agent / "skills/brain-task-sync").exists())
            self.assertEqual((agent / "dfwsc-hooks").resolve(), ROOT / "ai-code-agents/claude")
            self.assertFalse((agent / "hooks").exists())
            self.assertFalse((agent / "local-hooks").exists())

    def test_omp_skill_manifest_is_sanitized_and_resolves(self):
        manifest = ROOT / "ai-code-agents/omp/skills"
        forbidden = (r"\bbrain\b", r"craft-digital-brain", r"dfwsc-stack")
        links = list(manifest.iterdir())
        self.assertTrue(links)
        for skill in links:
            self.assertTrue(skill.is_dir(), skill)
            self.assertTrue(skill.resolve().exists(), skill)
            for path in skill.rglob("*"):
                if path.is_file():
                    text = path.read_text(errors="replace")
                    lowered = text.lower()
                    self.assertFalse(any(re.search(term, lowered) for term in forbidden), path)
                    self.assertNotIn("~/.claude/local-hooks", text, path)
                    self.assertNotRegex(text, r"~/\.claude/skills/(?:git-|pr-|dfwsc-|preflight|brain-)", path)
                    for ref in re.findall(r"~/\.omp/agent/dfwsc-hooks/([A-Za-z0-9_./-]+)", text):
                        self.assertTrue((ROOT / "ai-code-agents/claude" / ref).exists(), f"{path}: {ref}")
        for name in ("dfwsc-converge", "dfwsc-preflight", "dfwsc-ship", "dfwsc-verify"):
            self.assertFalse((manifest / name).exists(), name)

    def test_omp_copies_preserve_non_brain_skill_content(self):
        names = ("git-commit", "git-push", "git-pr",
                 "dfwsc-resume", "dfwsc-issues")
        for name in names:
            source = ".claude/skills" if name.startswith("dfwsc-") else "ai-code-agents/claude/skills"
            claude = (ROOT / source / name / "SKILL.md").read_text()
            omp = (ROOT / "ai-code-agents/omp/skills" / name / "SKILL.md").read_text()
            self.assertEqual(claude.splitlines()[0], omp.splitlines()[0], name)
            self.assertEqual(claude.splitlines()[2], omp.splitlines()[2], name)
        # claude/skills/preflight is a pre-existing absolute link outside this
        # repository, so assert the OMP copy's frontmatter directly instead of
        # depending on a checkout the test machine may not have.
        preflight = (ROOT / "ai-code-agents/omp/skills/preflight/SKILL.md").read_text().splitlines()
        self.assertEqual(preflight[0], "---")
        self.assertEqual(preflight[1], "name: preflight")
        self.assertEqual(
            preflight[2],
            "description: Self-review a change against the things CodeRabbit actually flags, "
            "fix them, then hand a clean branch to CodeRabbit. Use before pushing a branch or "
            'opening a PR, when the user says "check this before I push", "preflight this", '
            '"review before CodeRabbit sees it", "catch anything obvious first", '
            '"run my PR review before I open the PR", or asks to tidy a change up ahead of '
            "review. Works in any repo.",
        )

    def test_omp_workflow_contracts_restore_non_brain_semantics(self):
        commit = (ROOT / "ai-code-agents/omp/skills/git-commit/SKILL.md").read_text()
        push = (ROOT / "ai-code-agents/omp/skills/git-push/SKILL.md").read_text()
        pr = (ROOT / "ai-code-agents/omp/skills/git-pr/SKILL.md").read_text()
        issue = (ROOT / "ai-code-agents/omp/skills/git-issue/SKILL.md").read_text()
        verify = (ROOT / "ai-code-agents/omp/skills/git-verify/SKILL.md").read_text()
        review = (ROOT / "ai-code-agents/omp/skills/pr-review/SKILL.md").read_text()
        converge = (ROOT / "ai-code-agents/omp/skills/pr-converge/SKILL.md").read_text()
        self.assertIn('"result":{"proposed":[{"subject":"...","body":"...","files":["..."]}],"unstaged":["..."],"skipped":[{"path":"...","reason":"..."}],"left_staged":["..."]}', commit)
        self.assertIn('"result":{"committed":[{"sha":"<sha>","subject":"...","files":["..."]}],"unstaged":["..."],"skipped":[{"path":"...","reason":"..."}],"left_staged":["..."]}', commit)
        self.assertIn("5. On success, re-run `git-facts.sh` and report `push_ref` as `upstream`.", push)
        self.assertIn('"result":{"pushed_sha":"<sha>","remote":"origin","upstream":"origin/<branch>","new_branch":true}', push)
        self.assertIn('"result":{"repo":"<OWNER/REPO>","pr_url":"<url>","title":"...","base":"main","template_used":"repo|sop","loc":{"insertions":0,"deletions":0,"total":0,"cap":200},"codeowners":["..."]}', pr)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/git-facts.sh", commit)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/git-facts.sh", push)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/git-facts.sh", pr)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/gh-repo.sh", pr)
        self.assertIn("~/.omp/agent/dfwsc-hooks/skills/git-pr/templates/pr-body.md", pr)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/git-facts.sh", issue)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/gh-repo.sh", issue)
        self.assertIn("~/.omp/agent/dfwsc-hooks/skills/git-issue/templates/issue-body.md", issue)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/run-checks.sh", verify)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/git-facts.sh", verify)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/record-review.sh", review)
        self.assertIn("~/.omp/agent/dfwsc-hooks/local-hooks/record-review.sh", converge)
        self.assertIn("~/.omp/agent/dfwsc-hooks/skills/pr-converge/templates.md", converge)
        self.assertIn("~/.omp/agent/dfwsc-hooks/bin/goal-line", converge)
        self.assertIn("~/.omp/agent/dfwsc-hooks/bin/pr-wait", converge)
        self.assertIn("~/.omp/agent/dfwsc-hooks/bin/pr-land", converge)
        templates = (ROOT / "ai-code-agents/omp/skills/pr-converge/templates.md").read_text()
        self.assertIn("~/.omp/agent/dfwsc-hooks/bin/goal-line", templates)
        self.assertNotIn("on PATH", converge)
        self.assertNotIn("/ship", converge)
        self.assertNotIn("/steward", converge)
        for text in (commit, push, pr, issue, verify, review, converge):
            self.assertNotIn("~/.claude", text)
            self.assertNotRegex(text, r'"brain_task"|Brain-Task|brain-task-sync|Saved Brain task')

    def test_omp_preflight_is_repository_agnostic(self):
        preflight = (ROOT / "ai-code-agents/omp/skills/preflight/SKILL.md").read_text()
        for pattern in (
            r"(?i)craft", r"xl-configurator", r"xl-dashboard", r"docs/coderabbit\.md",
            r"1,471", r"nine repositories", r"this organisation",
            r"bun run typecheck", r"bun run build", r"cd src/review",
            r"npm run fallow:audit", r"npx tsx scripts/lint-migrations",
            r"\b(?:489|399|115|97|90|71|54|47|37|29|27|23|220)\b",
        ):
            self.assertNotRegex(preflight, pattern, pattern)
        self.assertIn("repository's own documented typecheck, build, test and", preflight)

    def test_omp_forbidden_references_cover_omp_surface(self):
        forbidden = (r"\bbrain\b", r"craft-digital-brain", r"dfwsc-stack")
        omp = ROOT / "ai-code-agents/omp"
        paths = [
            omp / name
            for name in ("README.md", "AGENTS.md", "RULES.md", "APPEND_SYSTEM.md", "config.yml", "mcp.json")
        ]
        for root in (omp / "agents", omp / "extensions", omp / "test"):
            paths.extend(path for path in root.rglob("*") if path.is_file())
        for skill in (omp / "skills").iterdir():
            paths.extend(path for path in skill.rglob("*") if path.is_file())
        for path in paths:
            text = path.read_text(errors="replace").lower()
            self.assertFalse(any(re.search(term, text) for term in forbidden), path)
        self.assertNotRegex((omp / "mcp.json").read_text().lower(), r"\bbrain\b")
