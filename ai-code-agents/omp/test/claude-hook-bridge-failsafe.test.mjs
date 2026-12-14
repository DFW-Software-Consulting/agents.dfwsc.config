// Fail-safe tests: bridge-internal errors block, the env recovery switch, odd cwd values, byte cap.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const bridge = join(ompRoot, "extensions/claude-hook-bridge")
const { runBridge, defaultClaudeDir } = await import(join(bridge, "run.ts"))
const { makeExtension } = await import(join(bridge, "bridge.ts"))

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "bridge-safe-")))
test.after(() => rmSync(tmp, { recursive: true, force: true }))
const one = (file) => [{ file, dir: "local-hooks", interpreter: "bash" }]
function fakeClaude(name, body) {
  const root = mkdtempSync(join(tmp, "claude-"))
  mkdirSync(join(root, "local-hooks"))
  writeFileSync(join(root, "local-hooks", name), body)
  return root
}
const base = { command: "git status", cwd: tmp, sessionId: "s", agent: { kind: "main" }, env: process.env }
const register = (deps) => {
  let handler
  makeExtension(deps)({ on: (e, h) => e === "tool_call" && (handler = h) })
  return handler
}
const ctxOf = (over = {}) => ({ cwd: tmp, agent: { kind: "main" }, sessionManager: { getSessionId: () => "s" }, ...over })

// 1. internal errors block
test("an exception in the bridge's own code blocks the call and names the recovery switch", async () => {
  const h = register({ run: async () => { throw new Error("boom") }, env: {} })
  const r = await h({ toolName: "bash", input: { command: "ls" } }, ctxOf())
  assert.equal(r.block, true)
  assert.match(r.reason, /bridge failed/)
  assert.match(r.reason, /OMP_HOOK_BRIDGE=off/)
})

test("a script crash still allows with a warning", async () => {
  const root = fakeClaude("crash.sh", "#!/usr/bin/env bash\nexit 1\n")
  const r = await runBridge({ ...base, claudeDir: root, scripts: one("crash.sh") })
  assert.equal(r.block, false)
  assert.match(r.warnings.join("\n"), /exited 1/)
})

// 2. recovery switch
test("OMP_HOOK_BRIDGE=off: a force push is not checked and one visible notice is produced", async () => {
  const notes = []
  const h = register({ env: { OMP_HOOK_BRIDGE: "off" } })
  const ctx = ctxOf({ hasUI: true, ui: { notify: (m) => notes.push(m) } })
  const first = await h({ toolName: "bash", input: { command: "git push --force origin x" } }, ctx)
  assert.equal(first.block, undefined)
  assert.match(first.additionalContext, /OMP_HOOK_BRIDGE=off/)
  assert.equal(notes.length, 1)
  const second = await h({ toolName: "bash", input: { command: "git push --force origin x" } }, ctx)
  assert.equal(second, undefined)
  assert.equal(notes.length, 1, "said once")
})

test("the switch is read from the environment only: other values leave the bridge on", async () => {
  let called = false
  const h = register({ env: { OMP_HOOK_BRIDGE: "on" }, run: async () => ((called = true), { block: false, notices: [], warnings: [] }) })
  await h({ toolName: "bash", input: { command: "ls" } }, ctxOf())
  assert.equal(called, true)
})

// 3. cwd edge cases
for (const [label, cwd] of [["empty", ""], ["a number", 5], ["null", null]]) {
  test(`runBridge blocks when cwd is ${label}`, async () => {
    const r = await runBridge({ ...base, cwd })
    assert.equal(r.block, true)
    assert.match(r.reason, /working directory/)
  })
  test(`the extension blocks when the session cwd is ${label}`, async () => {
    let called = false
    const h = register({ run: async () => ((called = true), { block: false, notices: [], warnings: [] }), env: {} })
    const r = await h({ toolName: "bash", input: { command: "ls" } }, ctxOf({ cwd }))
    assert.equal(r.block, true)
    assert.match(r.reason, /working directory/)
    assert.equal(called, false)
  })
}

test("a relative override dir works the same as its absolute form", async () => {
  const root = fakeClaude("ok.sh", "#!/usr/bin/env bash\ncat >/dev/null\n")
  const rel = relative(process.cwd(), root)
  const abs = await runBridge({ ...base, claudeDir: root, scripts: one("ok.sh") })
  const viaRel = await runBridge({ ...base, claudeDir: rel, scripts: one("ok.sh") })
  assert.deepEqual(viaRel, abs)
  assert.deepEqual(viaRel.warnings, [])
  const viaEnv = await runBridge({ ...base, env: { ...process.env, OMP_HOOK_BRIDGE_CLAUDE_DIR: rel }, scripts: one("ok.sh") })
  assert.deepEqual(viaEnv.warnings, [])
  assert.equal(defaultClaudeDir({ OMP_HOOK_BRIDGE_CLAUDE_DIR: rel }), root)
})

// 4. cap counts bytes
test("multi-byte output is counted in bytes", async () => {
  // 400000 three-byte characters = 1.2 MB, only 400000 characters.
  const root = fakeClaude("wide.sh", `#!/usr/bin/env bash\nhead -c 400000 /dev/zero | tr '\\0' 'x' | sed 's/x/€/g'\n`)
  const r = await runBridge({ ...base, claudeDir: root, scripts: one("wide.sh"), maxOutputBytes: 1_000_000 })
  assert.match(r.warnings.join("\n"), /output exceeded/)
})
