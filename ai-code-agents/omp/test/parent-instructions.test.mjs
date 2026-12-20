// What the parent is told (APPEND_SYSTEM.md) must stay true: the example `task` call passes the real routing guard and
// the real acceptance-criteria hook on the first try, a Model reason glued to a sentence does not, and a plain-file read
// is allowed by the instructions and by the gate.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { execFileSync } from "node:child_process"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(root, "extensions/claude-hook-bridge/bridge.ts"))
const { decideGate } = await import(join(root, "extensions/delegate-gate/decide.ts"))
const append = readFileSync(join(root, "APPEND_SYSTEM.md"), "utf8")

const home = realpathSync(mkdtempSync(join(tmpdir(), "parent-instr-")))
mkdirSync(join(home, ".claude"))
const repo = join(home, "repo")
mkdirSync(repo)
const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }
for (const k of Object.keys(gitEnv)) if (/^(CLAUDE_|OMP_)/.test(k)) delete gitEnv[k]
const git = (...a) => execFileSync("git", a, { cwd: repo, env: gitEnv })
git("init", "-q", "-b", "main")
git("config", "user.name", "t")
git("config", "user.email", "t@example.invalid")
writeFileSync(join(repo, "a.txt"), "a\n")
git("add", "a.txt")
git("commit", "-q", "-m", "init")
git("worktree", "add", "-q", "-b", "feature", join(home, "wt"))
test.after(() => rmSync(home, { recursive: true, force: true }))

// The seed config's roles and the agents' model lines, read from the repo (the first `modelRoles:` block, agents/*.md, and
// the `sonic` override under `task:`), so the test follows the real routing.
const seed = readFileSync(join(root, "config.yml"), "utf8")
const rolesBlock = /^modelRoles:\n((?:  .*\n)+)/m.exec(seed)?.[1] ?? ""
const modelRoles = Object.fromEntries([...rolesBlock.matchAll(/^  ([\w-]+):\s*(\S+)/gm)].map((m) => [m[1], m[2]]))
const modelOf = (name) => (/^model:\s*"?([^"\n]+)"?/m.exec(readFileSync(join(root, "agents", `${name}.md`), "utf8"))?.[1] ?? "").split(",").map((x) => x.trim())
const sonic = /^ {4}sonic:\s*"([^"]+)"/m.exec(seed)?.[1].split(",").map((x) => x.trim())
const agents = [
  { name: "sonic", model: sonic },
  { name: "codebase-locator", model: modelOf("codebase-locator") },
  { name: "executor", model: modelOf("executor") },
]
test("the routing inputs were read from the repo", () => {
  assert.ok(modelRoles["sub-small"] && modelRoles["sub-work"] && modelRoles["claude-work"], JSON.stringify(modelRoles))
  assert.ok(sonic?.length && modelOf("executor").length && modelOf("codebase-locator").length)
})
const events = {}
makeExtension({ env: {}, scriptEnv: { ...gitEnv, PUBLIC_TEXT_GATE_NO_NETWORK: "1" }, taskRouting: () => ({ agents, modelRoles }) })({ on: (e, fn) => (events[e] = fn) })
const ctx = { cwd: join(home, "wt"), agent: { kind: "main", id: "m", name: "main" }, sessionManager: { getSessionId: () => "s1" } }
const task = (input) => events.tool_call({ toolName: "task", input }, ctx)

const example = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(append)?.[1] ?? "null")
const withItem = (patch) => ({ ...example, tasks: [{ ...example.tasks[0], ...patch }] })

test("the example task call in APPEND_SYSTEM.md passes the routing guard and the acceptance hook", async () => {
  assert.ok(example?.tasks?.length, "APPEND_SYSTEM.md has a json example")
  assert.equal(await task(example), undefined)
})

test("the same call for a non-small agent needs the Model reason on its own line, and a Done when", async () => {
  const body = example.tasks[0].task
  const own = `${body}\n\nModel reason: a small agent cannot judge this change across files.`
  assert.equal(await task(withItem({ agent: "executor", task: own })), undefined)
  const glued = `${body.split("\n\nDone when")[0]} Model reason: a small agent cannot judge this change.\n\nDone when:\n- x`
  const r1 = await task(withItem({ agent: "executor", task: glued }))
  assert.equal(r1?.block, true)
  assert.match(r1.reason, /Model reason/)
  const r2 = await task(withItem({ agent: "executor", task: body }))
  assert.equal(r2?.block, true)
  assert.match(r2.reason, /Model reason/)
  const r3 = await task(withItem({ agent: "sonic", task: body.split("\n\nDone when")[0] }))
  assert.equal(r3?.block, true)
  assert.match(r3.reason, /Done when/)
})

test("the instructions tell the parent to read plain files, and the gate lets it", () => {
  assert.match(append, /`read` a plain file/)
  assert.match(append, /Do not refuse a plain-file read/)
  assert.doesNotMatch(append, /reads a file only to check/i)
  for (const path of ["/tmp/omp-test.txt", "src/a.ts:1-20"]) {
    assert.deepEqual(decideGate({ tool: "read", input: { path }, agentKind: "main", offFile: { exists: false }, env: {}, now: Date.now() }), { block: false })
  }
})

test("the main rule is in the instructions: writes, edits, tests, builds and merges go to a subagent", () => {
  assert.match(append, /writes, edits, tests, builds and merges? (all )?go to a subagent/i)
})

test("the orchestrator and AGENTS text agree: plain-file reads allowed, searches and directories not", () => {
  const orch = readFileSync(join(root, "agents", "orchestrator.md"), "utf8")
  assert.match(orch, /reading is allowed, searching and directory listings are not/)
  assert.doesNotMatch(readFileSync(join(root, "AGENTS.md"), "utf8"), /reads a file only/i)
})

test("the refusal for a Model reason glued to a sentence names the own-line rule", async () => {
  const glued = `${example.tasks[0].task.split("\n\nDone when")[0]} Model reason: a small agent cannot judge this change.\n\nDone when:\n- x`
  const r = await task(withItem({ agent: "executor", task: glued }))
  assert.equal(r?.block, true)
  assert.match(r.reason, /Model reason:/)
  assert.match(r.reason, /on its own line, not at the end of another sentence/)
  assert.match(r.reason, /at least four words/)
})
