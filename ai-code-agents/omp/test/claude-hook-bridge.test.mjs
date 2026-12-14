// Tests for the Claude hook bridge: pure payload builder and result parser, then the runner
// against the real hook scripts under a temp HOME and a temp git repo.

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const bridge = join(ompRoot, "extensions/claude-hook-bridge")
const { buildPayload } = await import(join(bridge, "payload.ts"))
const { parseHookResult } = await import(join(bridge, "result.ts"))
const { SCRIPTS } = await import(join(bridge, "manifest.ts"))
const { runBridge } = await import(join(bridge, "run.ts"))

// --- payload ---
test("main agent payload has the Claude PreToolUse shape and no agent fields", () => {
  const p = buildPayload({ command: "git status", cwd: "/repo", sessionId: "s1", agent: { kind: "main", id: "m", name: "main" } })
  assert.deepEqual(p, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status" }, cwd: "/repo", session_id: "s1" })
})

test("subagent payload carries agent_id and agent_type", () => {
  const p = buildPayload({ command: "ls", cwd: "/repo", sessionId: "s1", agent: { kind: "sub", id: "a1", name: "task" } })
  assert.equal(p.agent_id, "a1")
  assert.equal(p.agent_type, "task")
  assert.equal(p.tool_name, "Bash")
})

test("a missing agent is treated as main", () => {
  const p = buildPayload({ command: "ls", cwd: "/repo", sessionId: "s1" })
  assert.equal("agent_id" in p, false)
})

// --- parser ---
const out = (stdout, over = {}) => parseHookResult({ stdout, stderr: "", exitCode: 0, ...over })
const decision = (d, reason, extra = {}) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: d, permissionDecisionReason: reason, ...extra } })

test("deny blocks with the script reason", () => {
  const r = out(decision("deny", "no force push"))
  assert.equal(r.block, true)
  assert.match(r.reason, /no force push/)
})

test("ask also blocks and tells the user to run or approve it themselves", () => {
  const r = out(decision("ask", "lease push"))
  assert.equal(r.block, true)
  assert.match(r.reason, /lease push/)
  assert.match(r.reason, /yourself|themselves|user/i)
})

test("exit 2 blocks with stderr as the reason", () => {
  const r = parseHookResult({ stdout: "", stderr: "stop it\n", exitCode: 2 })
  assert.equal(r.block, true)
  assert.match(r.reason, /stop it/)
})

test("additionalContext is passed on without blocking", () => {
  const r = out(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "run checks first" } }))
  assert.equal(r.block, false)
  assert.equal(r.additionalContext, "run checks first")
  assert.equal(r.warning, undefined)
})

test("clean allow: empty output, exit 0, no warning", () => {
  const r = out("")
  assert.deepEqual({ block: r.block, warning: r.warning, ctx: r.additionalContext }, { block: false, warning: undefined, ctx: undefined })
})

test("garbage output allows with a warning", () => {
  const r = out("not json at all")
  assert.equal(r.block, false)
  assert.match(r.warning, /unparseable|not valid|garbage|json/i)
})

test("non-zero exit other than 2 allows with a warning", () => {
  const r = parseHookResult({ stdout: decision("deny", "x"), stderr: "boom", exitCode: 127 })
  assert.equal(r.block, false)
  assert.match(r.warning, /127/)
})

test("timeout allows with a warning", () => {
  const r = parseHookResult({ stdout: "", stderr: "", exitCode: null, timedOut: true })
  assert.equal(r.block, false)
  assert.match(r.warning, /timed out/)
})

// --- manifest ---
test("manifest lists the scripts run on bash calls in the fixed order (delegate-gate first, then the original seven, merge-gate and the redirect gate appended)", () => {
  assert.deepEqual(
    SCRIPTS.filter((s) => s.kinds?.includes("bash")).map((s) => s.file),
    ["delegate-gate.sh", "git-guard.sh", "commit-gate.sh", "pr-gate.sh", "checks-gate.sh", "public-repo-text-gate.sh", "worktree-gate.sh", "no-agent-mention.py", "merge-gate.sh", "no-google-url-redirect.sh"],
  )
})

// --- real scripts, temp HOME, temp repo ---
const home = realpathSync(mkdtempSync(join(tmpdir(), "bridge-home-")))
mkdirSync(join(home, ".claude"))
const repo = join(home, "repo")
mkdirSync(repo)
const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }
for (const k of Object.keys(gitEnv)) if (/^CLAUDE_/.test(k)) delete gitEnv[k]
const git = (...a) => execFileSync("git", a, { cwd: repo, env: gitEnv })
git("init", "-q", "-b", "main")
git("config", "user.name", "t")
git("config", "user.email", "t@example.invalid")
git("commit", "-q", "--allow-empty", "-m", "init")
const env = { ...gitEnv, PUBLIC_TEXT_GATE_NO_NETWORK: "1" }
const run = (command, over = {}) => runBridge({ command, cwd: repo, sessionId: "s1", agent: { kind: "main" }, env, ...over })
test.after(() => rmSync(home, { recursive: true, force: true }))

test("real scripts: a force push is blocked by the git guard", async () => {
  const r = await run("git push --force origin feature")
  assert.equal(r.block, true)
  assert.match(r.reason, /force/i)
})

test("real scripts: a commit with --no-verify is blocked", async () => {
  const r = await run("git commit --no-verify -m x")
  assert.equal(r.block, true)
  assert.match(r.reason, /no-verify|hook/i)
})

test("real scripts: git status is allowed with no warning", async () => {
  const r = await run("git status")
  assert.equal(r.block, false)
  assert.deepEqual(r.warnings, [])
})

test("real scripts also gate subagents", async () => {
  const r = await run("git push --force origin feature", { agent: { kind: "sub", id: "a1", name: "task" } })
  assert.equal(r.block, true)
})

test("one missing script blocks the call and names the script and the recovery switch", async () => {
  const scripts = [SCRIPTS[0], { file: "gone.sh", dir: "local-hooks", interpreter: "bash" }]
  const r = await run("git status", { scripts })
  assert.equal(r.block, true)
  assert.match(r.reason, /gone\.sh/)
  assert.match(r.reason, /OMP_HOOK_BRIDGE=off/)
})

test("a script that cannot be spawned blocks and names the script", () => {
  const r = parseHookResult({ stdout: "", stderr: "", exitCode: null, spawnError: "spawn EAGAIN" })
  assert.equal(r.block, true)
  assert.match(r.reason, /EAGAIN/)
})
