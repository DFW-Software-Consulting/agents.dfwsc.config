// Unit tests for the personal safety-guard plugin's command classifier.
// Commands are plain strings passed to blockedReason; nothing is executed.

import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ocRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { blockedReason } = await import(join(ocRoot, "plugins/safety-guard/index.ts"))

const CONFIG = "Git configuration changes are blocked"

test("git config access stays blocked", () => {
  for (const command of [
    "git config user.name x",
    "git config --global core.editor vim",
    "git config --get user.email",
    "git --git-dir=.git config user.name x",
    "git -C ../agents.dfwsc.config-main config user.name x",
    "git\tconfig user.name x",
    "git \\\n  config user.name x",
    'git "config" user.name x',
    "git con''fig user.name x",
    "git \\config user.name x",
    "git-config user.name x",
    "git --config-env=user.name=NAME commit -m x",
    "git clone --config core.autocrlf=false repo dir",
    "git clone --config=core.autocrlf=false repo dir",
    "bash -c 'git config user.name x'",
    'sh -c "git config user.name x"',
    "echo $(git config --get user.name)",
    "echo `git config --get user.name`",
    "git status; git config user.name x",
    "git status && git config user.name x",
    "git status | xargs git config user.name",
    "env GIT_DIR=.git git config user.name x",
    "git status && echo x >> .git/config",
    "git status && cat .git/config",
  ]) {
    assert.equal(blockedReason(command), CONFIG, command)
  }
})

test("read-only and normal git commands whose paths contain dotted 'config' are allowed", () => {
  for (const command of [
    "git -C ../agents.dfwsc.config-main status --short",
    "git -C ../agents.dfwsc.config-opencode-baseline diff --stat",
    "cd ../agents.dfwsc.config-main && git status && git diff",
    "git add ai-code-agents/opencode/plugins/safety-guard/index.ts && git commit -m 'Fix guard'",
    "git diff -- ~/.config/opencode/opencode.json",
    "git log --oneline -- vite.config.ts drizzle.config.js",
    "git add drizzle.config.js",
    "git status && grep -rn hook ../agents.dfwsc.config-main/ai-code-agents",
    "git diff --cached && grep -n safety ~/.config/opencode/README.md",
    "git show HEAD:eslint-config/index.js",
  ]) {
    assert.equal(blockedReason(command), undefined, command)
  }
})

test("other rules still fire on commands that mention the repository path", () => {
  assert.equal(blockedReason("git -C ../agents.dfwsc.config-main push --force"), "Force push is blocked")
  assert.equal(blockedReason("git -C ../agents.dfwsc.config-main commit --no-verify -m x"), "Git hook bypass (--no-verify) is blocked")
  assert.equal(blockedReason("git -c core.hooksPath=/dev/null -C ../agents.dfwsc.config-main commit -m x"), "Changing or overriding core.hooksPath is blocked")
})

test("combined short flags that hide a hook skip or a force are blocked", () => {
  for (const command of [
    "git commit -nm x",
    "git commit -anm x",
    "git commit -sn -m x",
    "git commit -an",
    "git -C d commit -nm x",
    "git push -fu origin b",
    "git push -uf origin b",
  ]) {
    assert.notEqual(blockedReason(command), undefined, command)
  }
})

test("ordinary commit and push flags are not caught by the combined-flag rules", () => {
  for (const command of [
    "git commit -mn x",
    "git commit -mfoo",
    "git commit -uno -m x",
    "git commit -S -m x",
    'git commit -m "message"',
    'git commit -am "message"',
    "git push -u origin b",
    "git push -o f origin b",
    "git push -ofoo origin b",
    "git push --follow-tags",
    "git push -4 origin b",
  ]) {
    assert.equal(blockedReason(command), undefined, command)
  }
})

test("existing commit and push blocks keep their verdicts", () => {
  assert.equal(blockedReason("git commit -n -m x"), "Git hook bypass (commit -n) is blocked")
  assert.equal(blockedReason("git push -f"), "Force push is blocked")
  assert.equal(blockedReason("git push --force-with-lease"), "Force push is blocked")
})
