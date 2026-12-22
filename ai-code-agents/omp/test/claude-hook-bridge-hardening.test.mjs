// Hardening tests for the bridge: hung scripts, install lookup, cwd, input shape, output cap.
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const bridge = join(ompRoot, "extensions/claude-hook-bridge")
const { runBridge, defaultClaudeDir } = await import(join(bridge, "run.ts"))
const { parseHookResult } = await import(join(bridge, "result.ts"))
const { makeExtension } = await import(join(bridge, "bridge.ts"))

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "bridge-hard-")))
test.after(() => rmSync(tmp, { recursive: true, force: true }))

// A fake claude folder holding one script under local-hooks.
function fakeClaude(name, body) {
  const root = mkdtempSync(join(tmp, "claude-"))
  mkdirSync(join(root, "local-hooks"))
  writeFileSync(join(root, "local-hooks", name), body)
  return root
}
const one = (file) => [{ file, dir: "local-hooks", interpreter: "bash" }]
// A temp HOME and cache: git-guard and friends read and write state under them.
const base = { command: "git status", cwd: tmp, sessionId: "s", agent: { kind: "main" }, env: { ...process.env, HOME: tmp, XDG_CACHE_HOME: join(tmp, "cache") } }

// 1. timeout ends the wait even when a grandchild holds the pipes, and the group is killed
test("a hung script with a long-lived grandchild times out promptly and the group is killed", { timeout: 8000 }, async () => {
  const pidFile = join(tmp, "bg.pid")
  const root = fakeClaude("slow.sh", `#!/usr/bin/env bash\nsleep 30 &\necho $! > ${pidFile}\nsleep 30\n`)
  const started = Date.now()
  const r = await runBridge({ ...base, claudeDir: root, scripts: one("slow.sh"), timeoutMs: 300 })
  assert.ok(Date.now() - started < 3000, "returned within the timeout window")
  assert.equal(r.block, false)
  assert.match(r.warnings.join("\n"), /timed out/)
  await new Promise((res) => setTimeout(res, 200))
  const pid = Number(readFileSync(pidFile, "utf8").trim())
  assert.throws(() => process.kill(pid, 0), "the background child was killed with the group")
})

// 2. install lookup
test("defaultClaudeDir resolves through a symlinked extension folder", () => {
  const link = join(tmp, "ext-link")
  symlinkSync(bridge, link)
  const viaLink = defaultClaudeDir({ HOME: join(tmp, "isolated-home") }, pathToFileURL(join(link, "run.ts")).href)
  assert.equal(realpathSync(viaLink), realpathSync(join(ompRoot, "../claude")))
  assert.ok(existsSync(join(viaLink, "local-hooks/git-guard.sh")))
})
test("defaultClaudeDir prefers managed assets and ignores a bare PI root", () => {
  const agent = mkdtempSync(join(tmp, "agent-"))
  const home = mkdtempSync(join(tmp, "home-"))
  mkdirSync(join(home, ".omp/agent/dfwsc-hooks/local-hooks"), { recursive: true })
  mkdirSync(join(agent, "local-hooks"), { recursive: true })
  assert.equal(
    defaultClaudeDir({ PI_CODING_AGENT_DIR: agent, HOME: home }),
    join(home, ".omp/agent/dfwsc-hooks"),
  )

  mkdirSync(join(agent, "dfwsc-hooks", "local-hooks"), { recursive: true })
  assert.equal(defaultClaudeDir({ PI_CODING_AGENT_DIR: agent, HOME: home }), join(agent, "dfwsc-hooks"))
})
test("defaultClaudeDir treats an explicit override as authoritative", () => {
  const override = mkdtempSync(join(tmp, "override-"))
  const home = mkdtempSync(join(tmp, "override-home-"))
  mkdirSync(join(home, ".omp/agent/dfwsc-hooks/local-hooks"), { recursive: true })
  assert.equal(
    defaultClaudeDir({ OMP_HOOK_BRIDGE_CLAUDE_DIR: override, HOME: home }),
    override,
  )
})

test("an override pointing at an empty folder blocks and names the folder and the variable", async () => {
  const empty = mkdtempSync(join(tmp, "empty-"))
  const r = await runBridge({ ...base, claudeDir: empty })
  assert.equal(r.block, true)
  assert.ok(r.reason.includes(empty))
  assert.match(r.reason, /OMP_HOOK_BRIDGE_CLAUDE_DIR/)
})

test("an invalid explicit environment override fails closed", async () => {
  const empty = mkdtempSync(join(tmp, "env-empty-"))
  const home = mkdtempSync(join(tmp, "env-home-"))
  mkdirSync(join(home, ".omp/agent/dfwsc-hooks/local-hooks"), { recursive: true })
  const r = await runBridge({
    ...base,
    env: { ...base.env, OMP_HOOK_BRIDGE_CLAUDE_DIR: empty, HOME: home },
  })
  assert.equal(r.block, true)
  assert.match(r.reason, /none of the Claude hook scripts/)
  assert.match(r.reason, new RegExp(empty.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
})

test("a folder that does not exist blocks too", async () => {
  const r = await runBridge({ ...base, claudeDir: join(tmp, "nope") })
  assert.equal(r.block, true)
})

test("one missing script among present ones blocks and names it", async () => {
  const real = defaultClaudeDir({ HOME: join(tmp, "isolated-home") })
  const scripts = [...one("git-guard.sh"), ...one("not-there.sh")]
  const r = await runBridge({ ...base, claudeDir: real, scripts })
  assert.equal(r.block, true)
  assert.match(r.reason, /not-there\.sh/)
  assert.match(r.reason, /OMP_HOOK_BRIDGE=off/)
})

test("an interpreter that cannot be spawned blocks naming the script and the switch", async () => {
  const root = fakeClaude("ok.sh", "exit 0\n")
  const r = await runBridge({ ...base, claudeDir: root, scripts: [{ file: "ok.sh", dir: "local-hooks", interpreter: "no-such-interpreter" }] })
  assert.equal(r.block, true)
  assert.match(r.reason, /ok\.sh/)
  assert.match(r.reason, /OMP_HOOK_BRIDGE=off/)
})

// 3. cwd
test("a cwd that does not exist blocks with a clear reason", async () => {
  const r = await runBridge({ ...base, cwd: join(tmp, "gone") })
  assert.equal(r.block, true)
  assert.match(r.reason, /gone/)
})

test("payload cwd and spawn cwd are the same absolute directory", async () => {
  const outFile = join(tmp, "seen.txt")
  const root = fakeClaude("seen.sh", `#!/usr/bin/env bash\npwd -P > ${outFile}\njq -r .cwd >> ${outFile}\n`)
  await runBridge({ ...base, claudeDir: root, scripts: one("seen.sh"), cwd: tmp })
  const [spawnCwd, payloadCwd] = readFileSync(outFile, "utf8").trim().split("\n")
  assert.equal(spawnCwd, payloadCwd)
})

// 4. input shape: the bash tool's argument is a string `command` (omp://tools/bash.md, Inputs)
for (const [label, input] of [["missing", {}], ["a list", { command: ["git", "status"] }], ["empty", { command: "" }], ["a number", { command: 5 }], ["undefined input", undefined]]) {
  test(`a bash call whose command is ${label} is blocked, not passed through`, async () => {
    let called = false
    let handler
    makeExtension({ run: async () => ((called = true), { block: false, notices: [], warnings: [] }) })({ on: (e, h) => (handler = h) })
    const r = await handler({ toolName: "bash", input }, { cwd: tmp, agent: { kind: "main" } })
    assert.equal(r?.block, true)
    assert.match(r.reason, /command/)
    assert.equal(called, false)
  })
}

// 5. output cap
test("output beyond the cap is treated like garbage: allowed with a warning", async () => {
  const root = fakeClaude("big.sh", `#!/usr/bin/env bash\nhead -c 3000000 /dev/zero | tr '\\0' x\n`)
  const r = await runBridge({ ...base, claudeDir: root, scripts: one("big.sh") })
  assert.equal(r.block, false)
  assert.match(r.warnings.join("\n"), /output exceeded/)
})

test("parser: a truncated result allows with a warning even if the text looks like a deny", () => {
  const r = parseHookResult({ stdout: '{"hookSpecificOutput":{"permissionDecision":"deny"}}', stderr: "", exitCode: 0, truncated: true })
  assert.equal(r.block, false)
  assert.match(r.warning, /output exceeded/)
})

// 4. preflight: the scripts silently allow everything without jq or python3, so a missing tool blocks
function toolDir(names) {
  const dir = mkdtempSync(join(tmp, "bin-"))
  for (const n of names) {
    writeFileSync(join(dir, n), "#!/bin/sh\nexit 0\n")
    chmodSync(join(dir, n), 0o755)
  }
  return dir
}
for (const missing of ["bash", "jq", "python3"]) {
  test(`a missing ${missing} on the scripts' PATH blocks and names it`, async () => {
    const root = fakeClaude("ok.sh", "#!/usr/bin/env bash\nexit 0\n")
    const dir = toolDir(["bash", "jq", "python3"].filter((n) => n !== missing))
    const r = await runBridge({ ...base, env: { ...base.env, PATH: dir }, claudeDir: root, scripts: one("ok.sh") })
    assert.equal(r.block, true)
    assert.match(r.reason, new RegExp(missing))
    assert.match(r.reason, /OMP_HOOK_BRIDGE/)
  })
}

test("with bash, jq and python3 on PATH the preflight passes", async () => {
  const root = fakeClaude("ok.sh", "#!/bin/sh\nexit 0\n")
  const dir = toolDir(["bash", "jq", "python3"])
  const r = await runBridge({ ...base, env: { ...base.env, PATH: `${dir}:/bin:/usr/bin` }, claudeDir: root, scripts: one("ok.sh") })
  assert.equal(r.block, false)
})

test("OMP_HOOK_BRIDGE=off still bypasses the preflight", async () => {
  const dir = toolDir([])
  const handlers = {}
  const prev = process.env.OMP_HOOK_BRIDGE
  process.env.OMP_HOOK_BRIDGE = "off"
  try {
    makeExtension()({ on: (n, h) => (handlers[n] = h) })
  } finally {
    if (prev === undefined) delete process.env.OMP_HOOK_BRIDGE
    else process.env.OMP_HOOK_BRIDGE = prev
  }
  const r = await handlers.tool_call({ toolName: "bash", input: { command: "ls" } }, { cwd: tmp, hasUI: false })
  assert.equal(r?.block, undefined)
  void dir
})

// 5. one overall deadline for the chain
test("the overall deadline kills the running script and blocks with a clear reason", { timeout: 8000 }, async () => {
  const pidFile = join(tmp, "deadline.pid")
  const root = fakeClaude("slow.sh", `#!/usr/bin/env bash\nsleep 30 &\necho $! > ${pidFile}\nsleep 30\n`)
  const started = Date.now()
  const r = await runBridge({ ...base, claudeDir: root, scripts: one("slow.sh"), timeoutMs: 5000, deadlineMs: 300 })
  assert.ok(Date.now() - started < 3000, "returned at the deadline, not the per-script timeout")
  assert.equal(r.block, true)
  assert.match(r.reason, /deadline/)
  assert.match(r.reason, /slow\.sh/)
  await new Promise((res) => setTimeout(res, 200))
  const pid = Number(readFileSync(pidFile, "utf8").trim())
  assert.throws(() => process.kill(pid, 0), "no child survives the deadline")
})

test("the deadline is shared: later scripts do not start after it passes", async () => {
  const root = mkdtempSync(join(tmp, "claude-"))
  mkdirSync(join(root, "local-hooks"))
  writeFileSync(join(root, "local-hooks", "a.sh"), "#!/usr/bin/env bash\nsleep 0.4\nexit 0\n")
  writeFileSync(join(root, "local-hooks", "b.sh"), `#!/usr/bin/env bash\ntouch ${join(tmp, "b-ran")}\nexit 0\n`)
  const scripts = [...one("a.sh"), ...one("b.sh")]
  const r = await runBridge({ ...base, claudeDir: root, scripts, deadlineMs: 200 })
  assert.equal(r.block, true)
  assert.match(r.reason, /deadline/)
  assert.equal(existsSync(join(tmp, "b-ran")), false)
})

test("a per-script timeout under the deadline still allows with a warning", async () => {
  const root = fakeClaude("slow.sh", "#!/usr/bin/env bash\nsleep 30\n")
  const r = await runBridge({ ...base, claudeDir: root, scripts: one("slow.sh"), timeoutMs: 300, deadlineMs: 5000 })
  assert.equal(r.block, false)
  assert.match(r.warnings.join("\n"), /timed out/)
})
