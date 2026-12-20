// The main agent may not search: no grep or glob tool, no search through the shell, no directory or
// pattern reads. Lookups go to a small worker. Subagents keep every search. Inputs are plain data.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { decideGate, MAIN_TOOLS } = await import(join(ompRoot, "extensions/delegate-gate/decide.ts"))
const { makeExtension } = await import(join(ompRoot, "extensions/delegate-gate/index.ts"))

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0)
const gate = (over) => decideGate({ tool: "bash", input: { command: "ls" }, agentKind: "main", offFile: { exists: false }, env: {}, now: NOW, ...over })
const run = (command, over) => gate({ tool: "bash", input: { command }, ...over })

// The lookup agents the refusal may name must exist in agents/ or be omp built-ins.
const LOOKUP_AGENTS = ["codebase-locator", "Explore", "scout"]
const BUILT_IN = new Set(["scout"])
const SEARCH_REASON = /codebase-locator/

test("the main tool list has no grep or glob, and still has read, task and the coordination tools", () => {
  for (const t of ["grep", "glob", "find", "ast_grep"]) assert.ok(!MAIN_TOOLS.includes(t), t)
  for (const t of ["read", "bash", "task", "wait", "todo", "ask", "recall", "reflect", "retain", "context_notes", "new_context", "write", "edit"]) assert.ok(MAIN_TOOLS.includes(t), t)
})

test("main is blocked on grep and glob, and the refusal names real lookup agents and says not to retry", () => {
  for (const tool of ["grep", "glob"]) {
    const r = gate({ tool, input: { pattern: "x" } })
    assert.equal(r.block, true, tool)
    for (const name of LOOKUP_AGENTS) assert.match(r.reason, new RegExp(name), `${tool} names ${name}`)
    assert.match(r.reason, /do not retry|don't retry/i)
    assert.match(r.reason, /task tool/i)
  }
  for (const name of LOOKUP_AGENTS) assert.ok(BUILT_IN.has(name) || existsSync(join(ompRoot, "agents", `${name}.md`)), `${name} exists`)
})

test("a subagent keeps grep, glob and shell searches; the off switch and the env switch restore them for main", () => {
  for (const tool of ["grep", "glob"]) assert.equal(gate({ tool, input: {}, agentKind: "sub" }).block, false, tool)
  for (const command of ["grep -r x .", "find . -name a", "rg x", "git grep x", "ls -R", "git log -S x"]) assert.equal(run(command, { agentKind: "sub" }).block, false, command)
  assert.equal(gate({ tool: "grep", input: {}, env: { OMP_DELEGATE_GATE: "off" } }).block, false)
  assert.equal(gate({ tool: "grep", input: {}, offFile: { exists: true, mtimeMs: NOW - 1000 } }).block, false)
})

const SEARCH_CMDS = [
  "grep foo f", "grep -r foo .", "egrep x f", "fgrep x f", "rg x", "ag x", "ack x", "find . -name x", "fd x", "fdfind x", "locate x", "plocate x", "tree", "tree -L 2",
  "git grep x", "git --no-pager grep x", "git -C /repo grep x", "git -C /repo grep -n x -- src",
  "git log -S foo -n 5", "git log -Sfoo -n 5", "git log -G foo -n 5", "git log -Gfoo -n 5", "git log --grep=x -n 5", "git log --grep x -n 5", 'git log --grep="fix: x" -n 5', "git log -n 5 -i --grep x", "git rev-list --grep=x -n 5 HEAD",
  "ls -R", "ls -lR", "ls --recursive", "git ls-files | head -n 50", "git ls-files --others --exclude-standard | head -n 20",
  "/usr/bin/grep x f", "/bin/grep x f", "'grep' x f", '"grep" x f', "gr'e'p x f", "GREP x f", "Grep x f", "RG x", "FIND . -name x", "/usr/bin/find . -name x",
  "env grep x f", "FOO=1 grep x f", "command grep x f", "xargs grep x", "sudo find /", "nice rg x", "time grep x f",
  "git status | grep x", "git log -n 5 | grep x", "ls | rg x", "git status | find", "ls | egrep x", "git status && grep x f", "ls; find .", "git status || rg x", "git diff --stat | fgrep x", "git log -n 5 | head -n 5 | grep x",
]

test("main shell searches are refused, in every spelling, and the refusal points to a lookup worker", () => {
  for (const command of SEARCH_CMDS) {
    const r = run(command)
    assert.equal(r.block, true, command)
    assert.match(r.reason, SEARCH_REASON, command)
  }
})

test("what the main agent still needs from the shell stays allowed", () => {
  for (const command of [
    "git status", "git status -sb", "git diff --stat", "git diff --stat HEAD~1", "git diff --name-only main...HEAD", "git diff | head -n 200",
    "git log -n 5", "git log --oneline -n 10", "git log --author='A B' -n 5", "git log -p -n 3 | head -n 200", "git log -n 3 --stat | head -n 50",
    "git show HEAD:README.md | head -n 80", "git blame -L 1,20 src/a.ts | head -n 20", "git branch -a", "git branch --list 'feat/*'", "git tag -l", "git worktree list", "git describe --tags",
    "gh pr view 5 --json state", "gh pr view 5 | head -n 100", "gh pr list --limit 20", "gh pr checks 5", "gh pr diff 5 --name-only", "gh run view 1", "gh issue view 3 | head -n 100",
    "ls", "ls -la", "ls -lah src", "pwd", "stat a.txt", "which node", "date", "whoami", "uname -a",
    "git status | head -n 20", "git status | tail -n 5", "git status | wc -l", "ls | head -n 3",
  ]) assert.deepEqual(run(command), { block: false }, command)
})

test("main read: plain files, line selectors and internal schemes stay; directories, globs and patterns are refused", () => {
  const read = (path, over) => gate({ tool: "read", input: { path }, ...over })
  for (const path of ["src/a.ts", "/repo/src/a.ts", "src/a.ts:50-100", "src/a.ts:raw", "README.md:-20", "skill://x", "local://plan.md", "agent://abc", "memory://root/x.md"]) {
    assert.equal(read(path).block, false, path)
  }
  for (const path of ["src/*.ts", "**/*.ts", "src/**", "src/a?.ts", "src/[ab].ts", "src/{a,b}.ts", "src/", "/repo/", ".", "..", "./", "/", "src/.", "src/a.ts?q=x"]) {
    const r = read(path)
    assert.equal(r.block, true, path)
    assert.match(r.reason, SEARCH_REASON, path)
  }
  assert.equal(read("/repo/dir", { isDirectory: (p) => p === "/repo/dir" }).block, true)
  assert.equal(read("/repo/file.ts", { isDirectory: (p) => p === "/repo/dir" }).block, false)
  assert.equal(read("/repo/dir", { isDirectory: (p) => p === "/repo/dir", agentKind: "sub" }).block, false)
  assert.equal(read("src/*.ts", { agentKind: "sub" }).block, false)
})

// ---- wiring through a fake pi ------------------------------------------------
const FULL = ["read", "write", "edit", "bash", "eval", "task", "grep", "glob", "find", "web_search", "todo"]
function fakePi() {
  const handlers = {}
  const state = { active: [...FULL], sets: [] }
  const pi = {
    on: (name, fn) => void (handlers[name] = fn),
    getActiveTools: () => [...state.active],
    getAllTools: () => FULL.map((name) => ({ name })),
    setActiveTools: async (names) => (state.sets.push([...names]), (state.active = [...names])),
  }
  return { pi, handlers, state }
}
const tmp = () => mkdtempSync(join(tmpdir(), "gate-nosearch-"))
const agent = (kind) => ({ agent: { kind, id: "x", name: kind, depth: kind === "sub" ? 1 : 0 } })
const call = (toolName, input) => ({ type: "tool_call", toolName, toolCallId: "t1", input })

test("wiring: the main active list drops grep and glob; a subagent is untouched; off switch restores", async () => {
  const dir = tmp()
  const off = join(dir, "delegate-gate.off")
  const main = fakePi()
  makeExtension({ env: {}, offFile: off })(main.pi)
  await main.handlers.session_start({}, agent("main"))
  assert.ok(!main.state.active.includes("grep") && !main.state.active.includes("glob") && !main.state.active.includes("find"))
  assert.ok(main.state.active.includes("read") && main.state.active.includes("task"))
  writeFileSync(off, "")
  await main.handlers.turn_start({}, agent("main"))
  assert.deepEqual(main.state.active, FULL)
  const sub = fakePi()
  makeExtension({ env: {}, offFile: off })(sub.pi)
  await sub.handlers.session_start({}, agent("sub"))
  assert.equal(sub.state.sets.length, 0)
})

test("wiring: tool_call blocks main's grep and a directory read, passes a subagent, and an error still blocks main", async () => {
  const dir = tmp()
  mkdirSync(join(dir, "d"))
  writeFileSync(join(dir, "f.txt"), "x")
  const { pi, handlers } = fakePi()
  makeExtension({ env: {}, offFile: join(dir, "delegate-gate.off") })(pi)
  const run = handlers.tool_call
  assert.equal((await run(call("grep", { pattern: "x" }), agent("main"))).block, true)
  assert.equal((await run(call("bash", { command: "grep x f" }), agent("main"))).block, true)
  assert.equal((await run(call("read", { path: join(dir, "d") }), agent("main"))).block, true)
  assert.equal((await run(call("read", { path: dir }), agent("main"))).block, true)
  assert.equal(await run(call("read", { path: join(dir, "f.txt") }), agent("main")), undefined)
  assert.equal(await run(call("read", { path: join(dir, "d") }), agent("sub")), undefined)
  assert.equal(await run(call("grep", { pattern: "x" }), agent("sub")), undefined)
  assert.equal((await run(call("grep", { pattern: "x" }), {})).block, true)
  assert.equal((await run({ type: "tool_call", toolName: "read", input: { get path() { throw new Error("boom") } } }, agent("main"))).block, true)
})

test("the instruction files no longer offer the parent searching", () => {
  for (const f of ["APPEND_SYSTEM.md", "AGENTS.md", join("agents", "orchestrator.md")]) {
    const text = readFileSync(join(ompRoot, f), "utf8")
    assert.doesNotMatch(text, /read, glob(,| and) grep|read, glob, and grep|\(read, glob, grep\)/i, f)
  }
  const orch = readFileSync(join(ompRoot, "agents", "orchestrator.md"), "utf8")
  assert.match(orch, /^tools: read, task$/m)
  assert.match(orch, /codebase-locator/)
  assert.match(readFileSync(join(ompRoot, "APPEND_SYSTEM.md"), "utf8"), /never search|does not search|no search/i)
})
