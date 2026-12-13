// Classifier-only regressions. Command strings are never executed.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { blockedReason } from "../plugins/safety-guard/index.ts"

test("read-only inspection metadata is not a Git operation", () => {
  const inspection = `python3 - <<'PY'
import subprocess, json
status = subprocess.check_output(['git', '-C', root, 'status', '--porcelain'], text=True)
head = subprocess.check_output(['git', '-C', root, 'rev-parse', 'HEAD'], text=True)
print(json.dumps({'clean': True, 'head': head}))
PY`
  assert.equal(blockedReason(inspection), undefined)
  assert.equal(blockedReason('git status; echo \'{"clean": true}\''), undefined)
})

test("ordinary local branch deletion is delegated to host approval", () => {
  assert.equal(blockedReason("git branch -d feat/example"), undefined)
  assert.equal(blockedReason("git -C /repo branch -d feat/example"), undefined)
  assert.equal(blockedReason("git worktree remove /repo/task"), undefined)
  const config = JSON.parse(readFileSync(new URL("../global.opencode.json", import.meta.url), "utf8"))
  assert.ok(config.permissions.some(p => p.action === "shell" && p.resource === "*" && p.effect === "ask"))
  assert.ok(!config.policies.some(p => p.resource === "shell:*git*branch -d *" && p.effect === "deny"))
  assert.ok(config.policies.some(p => p.resource === "shell:*git*branch -D *" && p.effect === "deny"))
})

test("destructive operations and bypasses remain blocked", () => {
  for (const command of [
    "git clean -fd",
    "git clean :path -f",
    "git reset --hard HEAD",
    "git rebase main",
    "git restore file",
    "git filter-branch --all",
    "git filter-repo --path file",
    "git replace a b",
    "git update-ref refs/heads/main HEAD",
    "bash -c 'git clean -fd'",
    "git -C /repo clean -fd",
    "git status; git clean -fd",
    "git branch -D feat/example",
    "git worktree remove --force /repo/task",
    "git push --force",
    "git push origin --delete feature",
    "git commit --no-verify -m x",
    "git commit -nm x",
    "git -c core.hooksPath=/dev/null commit -m x",
  ]) assert.notEqual(blockedReason(command), undefined, command)
})
