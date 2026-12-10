"""Exercise shell cleanup and setup without reading real machine credentials."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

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
