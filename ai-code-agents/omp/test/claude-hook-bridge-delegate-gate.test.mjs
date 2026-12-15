// delegate-gate.sh as the second layer for the main agent's bash: first in the chain, skipped for
// subagents (the script treats a payload without agent_id as the main session) and while the omp
// delegate gate is off. One test runs the real script through the bridge.
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(ompRoot, "extensions/claude-hook-bridge/bridge.ts"))
const { SCRIPTS, scriptsFor } = await import(join(ompRoot, "extensions/claude-hook-bridge/manifest.ts"))

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "bridge-dg-")))
const ctx = (agent) => ({ cwd: tmp, agent, sessionManager: { getSessionId: () => "s" } })
const MAIN = { kind: "main" }
const SUB = { kind: "sub", id: "a1", name: "executor" }
const files = (scripts) => scripts.map((s) => s.file)

function stubbed(deps = {}) {
  const calls = []
  let handler
  makeExtension({ run: async (o) => (calls.push(o), { block: false, notices: [], warnings: [] }), env: {}, ...deps })({ on: (e, h) => e === "tool_call" && (handler = h) })
  return { calls, call: (agent, command = "git status") => handler({ toolName: "bash", input: { command } }, ctx(agent)) }
}

test("manifest: delegate-gate.sh is registered for bash and comes first", () => {
  assert.equal(SCRIPTS.find((s) => s.file === "delegate-gate.sh")?.dir, "local-hooks")
  assert.equal(scriptsFor("bash")[0].file, "delegate-gate.sh")
  assert.deepEqual(scriptsFor("file-write").map((s) => s.file).includes("delegate-gate.sh"), false)
})

test("main bash: the chain starts with delegate-gate.sh and keeps every other bash script in order", async () => {
  const h = stubbed()
  await h.call(MAIN)
  const names = files(h.calls[0].scripts)
  assert.equal(names[0], "delegate-gate.sh")
  assert.deepEqual(names, files(scriptsFor("bash")))
  assert.ok(names.includes("git-guard.sh") && names.includes("merge-gate.sh"))
})

test("a missing agent kind is treated as main: the script runs", async () => {
  const h = stubbed()
  await h.call(undefined)
  assert.equal(files(h.calls[0].scripts)[0], "delegate-gate.sh")
})

test("subagent bash: delegate-gate.sh is skipped, every other script still runs", async () => {
  const h = stubbed()
  await h.call(SUB)
  assert.deepEqual(files(h.calls[0].scripts), files(scriptsFor("bash")).filter((f) => f !== "delegate-gate.sh"))
  assert.equal(h.calls[0].agent.kind, "sub")
})

test("while the omp delegate gate is off the script is skipped for main too (the old unrestricted behaviour)", async () => {
  const envOff = stubbed({ env: { OMP_DELEGATE_GATE: "off" } })
  await envOff.call(MAIN)
  assert.ok(!files(envOff.calls[0].scripts).includes("delegate-gate.sh"))
  const dir = mkdtempSync(join(tmpdir(), "bridge-dg-agent-"))
  writeFileSync(join(dir, "delegate-gate.off"), "")
  const fileOff = stubbed({ env: { PI_CODING_AGENT_DIR: dir } })
  await fileOff.call(MAIN)
  assert.ok(!files(fileOff.calls[0].scripts).includes("delegate-gate.sh"))
  const none = stubbed({ env: { PI_CODING_AGENT_DIR: mkdtempSync(join(tmpdir(), "bridge-dg-none-")) } })
  await none.call(MAIN)
  assert.equal(files(none.calls[0].scripts)[0], "delegate-gate.sh")
})

// Real script, real bridge: Claude-shaped payload, main vs sub told apart by agent_id.
function real(agent, command) {
  const home = mkdtempSync(join(tmpdir(), "bridge-dg-home-"))
  const env = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: join(home, "agent"), CLAUDE_DELEGATE_GATE: "", OMP_DELEGATE_GATE: "" }
  delete env.CLAUDE_DELEGATE_GATE
  delete env.OMP_DELEGATE_GATE
  let handler
  makeExtension({ env, scriptEnv: env })({ on: (e, h) => e === "tool_call" && (handler = h) })
  return handler({ toolName: "bash", input: { command } }, ctx(agent))
}

test("real script: main `echo hi > f` and a test run are blocked by delegate-gate.sh, main `git status` passes", async () => {
  const write = await real(MAIN, "echo hi > /tmp/never-written-by-the-bridge-test")
  assert.equal(write?.block, true)
  assert.match(write.reason, /Delegation gate: the main session does not write files/)
  const checks = await real(MAIN, "npm test")
  assert.equal(checks?.block, true)
  assert.match(checks.reason, /Delegation gate: the main session does not run tests/)
  const ok = await real(MAIN, "git status")
  assert.ok(!ok?.block, JSON.stringify(ok))
})

test("real script: the same write from a subagent is not judged by delegate-gate.sh", async () => {
  const r = await real(SUB, "echo hi > /tmp/never-written-by-the-bridge-test")
  assert.ok(!r?.reason?.includes("Delegation gate"), JSON.stringify(r))
})
