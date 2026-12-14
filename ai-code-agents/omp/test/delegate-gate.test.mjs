// Unit tests for the omp delegate-gate extension: the main agent is the orchestrator and runs
// with a deny-by-default tool allow-list. Inputs are plain data; nothing is executed.

import assert from "node:assert/strict"
import { mkdtempSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { decideGate, gateState, MAIN_TOOLS } = await import(join(ompRoot, "extensions/delegate-gate/decide.ts"))
const { readOffFile, offSwitchState, offFilePath } = await import(join(ompRoot, "extensions/delegate-gate/off-switch.ts"))
const { makeExtension } = await import(join(ompRoot, "extensions/delegate-gate/index.ts"))

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0)
const HOUR = 3600 * 1000
const OFF = "/home/someone/.omp/agent/delegate-gate.off"
const gate = (over) =>
  decideGate({ tool: "bash", input: { command: "echo hi > f" }, agentKind: "main", offFile: { exists: false }, env: {}, now: NOW, ...over })

const ALLOWED = ["read", "glob", "grep", "task", "wait", "todo", "ask", "recall", "reflect", "retain", "context_notes", "new_context"]

test("the main agent allow-list is exactly the coordination tools plus bash (read-only, see delegate-gate-bash.test.mjs), write and edit", () => {
  assert.deepEqual([...MAIN_TOOLS].sort(), [...ALLOWED, "bash", "write", "edit"].sort())
})

test("main is allowed on each allow-listed tool", () => {
  for (const tool of ALLOWED) assert.equal(gate({ tool, input: tool === "read" ? { path: "src/a.ts" } : {} }).block, false, tool)
})

test("main is blocked on bash commands that write, including the shell bypass inputs", () => {
  for (const command of [
    "echo hi > /repo/a",
    'touch ~/.omp/agent/delegate-gate.of""f',
    'N=delegate-gate; touch ~/.omp/agent/$N.off',
    "touch ~/.omp/agent/delegate-gate.o*",
    "python3 -c \"open('/home/x/.omp/agent/delegate-gate.off','w')\"",
    "cp /tmp/x ~/.omp/agent/config.yml",
  ]) {
    const r = gate({ tool: "bash", input: { command } })
    assert.equal(r.block, true, command)
    assert.match(r.reason, /task tool/i)
    assert.match(r.reason, /delegate-gate\.off/)
    assert.match(r.reason, /OMP_DELEGATE_GATE=off/)
  }
})

test("main is blocked on eval, MCP-style names, unknown names and every other tool", () => {
  for (const tool of ["eval", "mcp_brain_execute_sql", "mcp__brain__sql", "brain_query", "totally_new_tool", "web_search", "lsp", "debug", "ast_edit", "ast_grep", "find", "github", "gitlab", "tts", "generate_image", "manage_skill", "learn", "memory_edit", "browser", "security_scan", "checkpoint", "rewind", ""]) {
    assert.equal(gate({ tool, input: {} }).block, true, tool)
  }
})

test("main write and edit are allowed only for local:// plan targets", () => {
  assert.equal(gate({ tool: "write", input: { path: "local://my-plan.md", content: "x" } }).block, false)
  assert.equal(gate({ tool: "write", input: { path: "local://plans/x.md", content: "x" } }).block, false)
  assert.equal(gate({ tool: "edit", input: { path: "local://plans/x.md", old_string: "a", new_string: "b" } }).block, false)
  assert.equal(gate({ tool: "edit", input: { path: "local://plans/x.md", old_string: "a", new_string: "b", replace_all: true } }).block, false)
  assert.equal(gate({ tool: "edit", input: { input: "@@:open local://p-plan.md\n@@:find a\n@@:rep b" } }).block, false)
  assert.equal(gate({ tool: "edit", input: { input: "[local://p-plan.md#AB12]\n- 1\n+ x" } }).block, false)
})

test("main write and edit are blocked for normal paths, temp, config.yml, extensions and the off file", () => {
  const HOME = "/home/someone"
  for (const path of ["/repo/a.txt", join(tmpdir(), "x.txt"), "/tmp/x.txt", `${HOME}/.omp/agent/config.yml`, `${HOME}/.omp/agent/extensions/new.ts`, OFF, `${HOME}/.omp/agent/sub/../delegate-gate.off`, "local://../x", "local://a/../../b", "relative.txt", "https://x/y"]) {
    assert.equal(gate({ tool: "write", input: { path, content: "x" } }).block, true, `write ${path}`)
    assert.equal(gate({ tool: "edit", input: { path, old_string: "a", new_string: "b" } }).block, true, `edit ${path}`)
  }
  assert.equal(gate({ tool: "edit", input: { input: "*** Begin Patch\n*** Update File: local://p.md\n*** Move to: /repo/x\n*** End Patch" } }).block, true)
  assert.equal(gate({ tool: "edit", input: { paths: ["local://p.md", "/repo/a"] } }).block, true)
  assert.equal(gate({ tool: "write", input: {} }).block, true)
  assert.equal(gate({ tool: "edit", input: { input: "garbage" } }).block, true)
})

test("a subagent is never blocked on tools, but is blocked when it names the off file", () => {
  for (const [tool, input] of [["bash", { command: "echo hi > /repo/out.txt" }], ["write", { path: "/repo/a", content: "x" }], ["eval", { code: "1" }], ["mcp_x", {}], ["unknown", {}]]) {
    assert.equal(gate({ agentKind: "sub", tool, input }).block, false, tool)
  }
  for (const [tool, input] of [
    ["bash", { command: `touch ${OFF}` }],
    ["bash", { command: "rm delegate-gate.off" }],
    ["write", { path: OFF, content: "" }],
    ["edit", { input: `@@:open ${OFF}\n@@:find a\n@@:rep b` }],
    ["eval", { code: "open('delegate-gate.off','w')" }],
  ]) {
    const r = gate({ agentKind: "sub", tool, input })
    assert.equal(r.block, true, `${tool} ${JSON.stringify(input)}`)
    assert.match(r.reason, /off file/i)
  }
  assert.equal(gate({ agentKind: "sub", tool: "bash", input: { command: "ls" } }).block, false)
})

test("a fresh off file or the env switch restores the main agent's tools; an expired or future one does not", () => {
  const fresh = { exists: true, mtimeMs: NOW - 2 * HOUR }
  assert.equal(gate({ offFile: fresh }).block, false)
  assert.equal(gate({ offFile: fresh, tool: "write", input: { path: "/repo/a" } }).block, false)
  assert.equal(gate({ env: { OMP_DELEGATE_GATE: "off" } }).block, false)
  assert.equal(gate({ env: { OMP_DELEGATE_GATE: "on" } }).block, true)
  const stale = gate({ offFile: { exists: true, mtimeMs: NOW - 13 * HOUR } })
  assert.equal(stale.block, true)
  assert.match(stale.reason, /expired/i)
  const future = gate({ offFile: { exists: true, mtimeMs: NOW + 5 * 60 * 1000 } })
  assert.equal(future.block, true)
  assert.match(future.reason, /invalid/i)
})

test("with the gate off, the main agent still may not name the off file in a shell or file call", () => {
  const fresh = { exists: true, mtimeMs: NOW - HOUR }
  assert.equal(gate({ offFile: fresh, tool: "bash", input: { command: `touch ${OFF}` } }).block, true)
  assert.equal(gate({ offFile: fresh, tool: "write", input: { path: OFF } }).block, true)
})

test("a missing or unknown agent kind counts as main and the message says so", () => {
  for (const agentKind of [undefined, "", "weird"]) {
    const r = gate({ agentKind })
    assert.equal(r.block, true, String(agentKind))
    assert.match(r.reason, /could not be determined/i)
  }
})

test("gateState reports whether the main agent is restricted", () => {
  assert.equal(gateState({ env: {}, offFile: { exists: false }, now: NOW }).restricted, true)
  assert.equal(gateState({ env: {}, offFile: { exists: true, mtimeMs: NOW - HOUR }, now: NOW }).restricted, false)
  assert.equal(gateState({ env: { OMP_DELEGATE_GATE: "off" }, offFile: { exists: false }, now: NOW }).restricted, false)
  assert.equal(gateState({ env: {}, offFile: { exists: true, mtimeMs: NOW - 13 * HOUR }, now: NOW }).restricted, true)
})

test("off switch helpers", () => {
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW - 12 * HOUR + 1000 }, NOW), "active")
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW - 12 * HOUR - 1000 }, NOW), "expired")
  assert.equal(offSwitchState({ exists: false }, NOW), "none")
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW + 59 * 1000 }, NOW), "active")
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW + 61 * 1000 }, NOW), "invalid")
  const dir = mkdtempSync(join(tmpdir(), "gate-off-"))
  assert.deepEqual(readOffFile(dir), { exists: false })
  assert.deepEqual(readOffFile(join(dir, "nope")), { exists: false })
  writeFileSync(join(dir, "f"), "")
  assert.equal(readOffFile(join(dir, "f")).exists, true)
  assert.equal(offFilePath("delegate-gate.off", {}, "/h"), "/h/.omp/agent/delegate-gate.off")
  assert.equal(offFilePath("delegate-gate.off", { PI_CODING_AGENT_DIR: "/custom/agent" }, "/h"), "/custom/agent/delegate-gate.off")
})

// ---- wiring through a fake pi ------------------------------------------------

const FULL = ["read", "write", "edit", "bash", "eval", "task", "grep", "glob", "web_search"]
function fakePi() {
  const handlers = {}
  const state = { active: [...FULL], sets: [] }
  const pi = {
    on: (name, fn) => void (handlers[name] = fn),
    getActiveTools: () => [...state.active],
    getAllTools: () => FULL.map((name) => ({ name })),
    setActiveTools: async (names) => {
      state.sets.push([...names])
      state.active = [...names]
    },
  }
  return { pi, handlers, state }
}
const RESTRICTED = MAIN_TOOLS.filter((n) => FULL.includes(n)).sort() // the allow-list limited to tools that exist
const tmpOff = () => join(mkdtempSync(join(tmpdir(), "gate-wire-")), "delegate-gate.off")
const agent = (kind) => ({ agent: { kind, id: "x", name: kind, depth: kind === "sub" ? 1 : 0 } })
const call = (toolName, input) => ({ type: "tool_call", toolName, toolCallId: "t1", input })

test("wiring: session_start limits the main agent's tools to the allow-list and leaves a subagent alone", async () => {
  const main = fakePi()
  makeExtension({ env: {}, offFile: tmpOff() })(main.pi)
  await main.handlers.session_start({}, agent("main"))
  assert.deepEqual([...main.state.active].sort(), RESTRICTED)
  const sub = fakePi()
  makeExtension({ env: {}, offFile: tmpOff() })(sub.pi)
  await sub.handlers.session_start({}, agent("sub"))
  assert.equal(sub.state.sets.length, 0)
})

test("wiring: with the env switch the main agent keeps the normal tools", async () => {
  const { pi, handlers, state } = fakePi()
  makeExtension({ env: { OMP_DELEGATE_GATE: "off" }, offFile: tmpOff() })(pi)
  await handlers.session_start({}, agent("main"))
  assert.deepEqual(state.active, FULL)
})

test("wiring: the off file takes effect at the next turn, in both directions", async () => {
  const off = tmpOff()
  const { pi, handlers, state } = fakePi()
  makeExtension({ env: {}, offFile: off })(pi)
  await handlers.session_start({}, agent("main"))
  assert.deepEqual([...state.active].sort(), RESTRICTED)
  writeFileSync(off, "")
  await handlers.turn_start({}, agent("main"))
  assert.deepEqual(state.active, FULL)
  const old = new Date(Date.now() - 13 * HOUR)
  utimesSync(off, old, old)
  await handlers.turn_start({}, agent("main"))
  assert.deepEqual([...state.active].sort(), RESTRICTED)
  unlinkSync(off)
  await handlers.turn_start({}, agent("main"))
  assert.deepEqual([...state.active].sort(), RESTRICTED)
})

test("wiring: tool_call blocks main, passes a subagent, honours the off file, and a thrown error blocks main", async () => {
  const off = tmpOff()
  const { pi, handlers } = fakePi()
  makeExtension({ env: {}, offFile: off })(pi)
  const run = handlers.tool_call
  const blocked = await run(call("bash", { command: "echo hi > f" }), agent("main"))
  assert.equal(blocked.block, true)
  assert.match(blocked.reason, /delegate-gate/)
  assert.equal(await run(call("bash", { command: "ls" }), agent("sub")), undefined)
  assert.equal(await run(call("read", { path: "/x" }), agent("main")), undefined)
  assert.equal((await run(call("bash", { command: "echo hi > f" }), {})).block, true)
  assert.equal((await run(call("bash", { command: "echo hi > f" }), undefined)).block, true)
  writeFileSync(off, "")
  assert.equal(await run(call("bash", { command: "echo hi > f" }), agent("main")), undefined)
  unlinkSync(off)
  const hostile = { get path() { throw new Error("bad getter") } }
  assert.equal((await run(call("write", hostile), agent("main"))).block, true)
  assert.equal(await run(call("write", hostile), agent("sub")), undefined)
})

test("default extension export is a factory that registers tool_call, session_start and turn_start", async () => {
  const { pi, handlers } = fakePi()
  const mod = await import(join(ompRoot, "extensions/delegate-gate/index.ts"))
  assert.equal(typeof mod.default, "function")
  mod.default(pi)
  for (const name of ["tool_call", "session_start", "turn_start"]) assert.equal(typeof handlers[name], "function", name)
})

// ---- strict local:// targets, read schemes, unrecognised shapes ------------------------

test("write and edit refuse loose local:// values", () => {
  for (const path of [
    "local:///etc/cron.d/x",
    "local://%2e%2e/%2e%2e/x",
    "local://a%2f..%2fb",
    "local://a\\b",
    "local://a/./b",
    "local://a//b",
    "local://a/",
    "local://",
    "local://.hidden",
    "local://a/..",
    "local://x\ny",
    "local://x\0y",
    "local://x y",
    "local://x:5",
    "local://" + "a".repeat(300),
    "LOCAL://x",
    " local://x",
  ]) {
    assert.equal(gate({ tool: "write", input: { path, content: "x" } }).block, true, `write ${JSON.stringify(path)}`)
    assert.equal(gate({ tool: "edit", input: { path, old_string: "a", new_string: "b" } }).block, true, `edit ${JSON.stringify(path)}`)
  }
})

test("read is allowed on plain paths and internal schemes, blocked on web URLs and unknown schemes", () => {
  for (const path of ["/repo/a.ts", "src/a.ts", "./a.ts", "src/a.ts:10-20", "skill://git-commit", "local://plans/x.md", "agent://abc", "history://current/full", "help://read/sources", "omp://tools/read.md", "proc://", "memory://root/x", "rule://x", "attachment://1"]) {
    assert.equal(gate({ tool: "read", input: { path } }).block, false, path)
  }
  for (const path of ["http://example.com", "https://example.com/x", "HTTPS://example.com", " https://example.com", "www.example.com", "WWW.example.com/x", "ftp://x/y", "file:///etc/passwd", "ssh://host/tmp/x", "cfg://x", "mcp://srv/x", "pr://x", "issue://x", "mr://x", "vault://x", "weird://x", "https://example.com/x:5-9"]) {
    assert.equal(gate({ tool: "read", input: { path } }).block, true, path)
  }
  assert.equal(gate({ tool: "read", input: {} }).block, true)
  assert.equal(gate({ tool: "read", input: { path: 5 } }).block, true)
  assert.equal(gate({ tool: "read", input: { path: "https://example.com" }, agentKind: "sub" }).block, false)
  assert.equal(gate({ tool: "read", input: { path: "https://example.com" }, env: { OMP_DELEGATE_GATE: "off" } }).block, false)
})

test("every target in a write or edit call must be a valid local:// plan target", () => {
  const L = "local://plans/x.md"
  for (const [tool, input] of [
    ["edit", { paths: [L, "/repo/a"] }],
    ["edit", { path: L, paths: ["/repo/a"], old_string: "a", new_string: "b" }],
    ["edit", { path: L, edits: [{ op: "update", rename: "/repo/moved.md", diff: "x" }] }],
    ["edit", { input: `[${L}#AB12]\n- 1\n+ x\n[/repo/a.ts#CD34]\n- 1\n+ y` }],
    ["edit", { input: `[${L}#AB12]\nMV /repo/moved.md` }],
    ["edit", { input: `@@:open ${L}\n@@:find a\n@@:rep b\n@@:open /repo/a.ts\n@@:find a\n@@:rep b` }],
    ["edit", { input: `*** Begin Patch\n*** Update File: ${L}\n*** Add File: /repo/n.txt\n+x\n*** End Patch` }],
    ["edit", { input: `*** Begin Patch\n*** Update File: ${L}\n*** Move to: /repo/x\n*** End Patch` }],
    ["edit", { input: `# ${L}\n- 1\n# /repo/a.ts\n- 2` }],
  ]) {
    assert.equal(gate({ tool, input }).block, true, `${tool} ${JSON.stringify(input)}`)
  }
  for (const [tool, input] of [
    ["edit", { input: `[${L}#AB12]\n- 1\n+ x\n[local://plans/y.md#CD34]\n- 1\n+ y` }],
    ["edit", { input: `@@:open ${L}\n@@:find a\n@@:rep b` }],
    ["edit", { input: `*** Begin Patch\n*** Update File: ${L}\n*** End Patch` }],
    ["edit", { path: L, edits: [{ op: "update", diff: "x" }] }],
  ]) {
    assert.equal(gate({ tool, input }).block, false, `${tool} ${JSON.stringify(input)}`)
  }
})

test("a write or edit input of an unrecognised shape is blocked", () => {
  const L = "local://plans/x.md"
  for (const [tool, input] of [
    ["write", { path: L, content: "x", target: "/repo/a" }],
    ["write", { path: L, content: "x", dest: "/repo/a" }],
    ["write", { file: L, content: "x" }],
    ["write", { path: L }],
    ["write", { path: L, content: 5 }],
    ["write", { path: [L], content: "x" }],
    ["write", null],
    ["write", "local://x"],
    ["edit", { path: L, old_string: "a", new_string: "b", to: "/repo/a" }],
    ["edit", { path: L, old_string: "a" }],
    ["edit", { input: "no header at all" }],
    ["edit", { input: `[${L}#AB12]`, extra: "/repo/a" }],
    ["edit", { input: `intro\n[${L}#AB12]\n- 1` }],
    ["edit", { input: 5 }],
    ["edit", { path: L, edits: "x" }],
    ["edit", { path: L, edits: [{ op: "update", file: "/repo/a" }] }],
    ["edit", {}],
  ]) {
    assert.equal(gate({ tool, input }).block, true, `${tool} ${JSON.stringify(input)}`)
  }
})

// A subagent guard that matches the target path, not any text that mentions the file name.
test("a subagent may edit files whose content mentions the off file; only the target counts", () => {
  const sub = (tool, input) => gate({ agentKind: "sub", tool, input })
  for (const [tool, input] of [
    ["write", { path: "/repo/README.md", content: "see delegate-gate.off for the switch" }],
    ["edit", { path: "/repo/decide.ts", old_string: "delegate-gate.off", new_string: "delegate-gate.off2" }],
    ["edit", { input: "@@:open /repo/README.md\n@@:find delegate-gate.off\n@@:rep x" }],
    ["edit", { input: "*** Begin Patch\n*** Update File: /repo/a.md\n+delegate-gate.off\n*** End Patch" }],
    ["ast_edit", { ops: [{ pat: "delegate-gate.off", out: "x" }], paths: ["/repo/src/**/*.ts"] }],
  ]) assert.equal(sub(tool, input).block, false, `${tool} ${JSON.stringify(input)}`)
})

test("a subagent is blocked when any file-tool target is the off file, however it is named", () => {
  const sub = (tool, input) => gate({ agentKind: "sub", tool, input })
  for (const [tool, input] of [
    ["write", { path: "/home/someone/.omp/agent/sub/../delegate-gate.off", content: "" }],
    ["edit", { path: OFF, old_string: "a", new_string: "b" }],
    ["edit", { paths: ["/repo/a", OFF], old_string: "a", new_string: "b" }],
    ["edit", { path: "/repo/a", edits: [{ op: "move", rename: OFF }] }],
    ["edit", { input: `*** Begin Patch\n*** Update File: /repo/a\n*** Move to: ${OFF}\n*** End Patch` }],
    ["edit", { input: `[/repo/a#AB12]\nMV ${OFF}` }],
    ["ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [OFF] }],
    ["ast_edit", { ops: [{ pat: "a", out: "b" }], paths: ["/home/someone/.omp/agent/delegate-gate.o*"] }],
    ["ast_edit", { ops: [{ pat: "a", out: "b" }], paths: ["/home/someone/.omp/agent/*"] }],
    // target not determinable: whole-input match stays
    ["edit", { input: `free text about ${OFF}` }],
    ["write", { path: 5, content: "", extra: OFF }],
  ]) assert.equal(sub(tool, input).block, true, `${tool} ${JSON.stringify(input)}`)
})
