// What the parent is told (APPEND_SYSTEM.md) must stay true: the example `task` call passes the real routing guard and
// the real acceptance-criteria hook on the first try, a Model reason glued to a sentence does not, and read-only lookups are
// delegated to small roles before the parent verifies worker evidence.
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
const { SEARCH_HELP } = await import(join(root, "extensions/delegate-gate/bash-allow.ts"))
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

test("the same call without its Model reason or Done when is refused, with the own-line rule", async () => {
  const full = example.tasks[0].task
  const noReason = full.replace(/Model reason:.*\n\n/, "")
  assert.notEqual(noReason, full)
  assert.equal(await task(withItem({ task: full })), undefined)
  const glued = `${full.split("\n\nModel reason")[0]} Model reason: a small agent cannot judge this change.\n\nDone when:\n- x`
  const r1 = await task(withItem({ task: glued }))
  assert.equal(r1?.block, true)
  assert.match(r1.reason, /Model reason/)
  const r2 = await task(withItem({ task: noReason }))
  assert.equal(r2?.block, true)
  assert.match(r2.reason, /Model reason/)
  const r3 = await task(withItem({ task: full.split("\n\nDone when")[0] }))
  assert.equal(r3?.block, true)
  assert.match(r3.reason, /Done when/)
  const r4 = await task(withItem({ agent: "sonic", task: noReason.split("\n\nDone when")[0] }))
  assert.equal(r4?.block, true)
  assert.match(r4.reason, /Done when/)
})

test("the instructions delegate named paths and the gate permits worker evidence", () => {
  assert.match(append, /Before any lookup, even a single named path, delegate to a lookup agent/)
  for (const key of ["cfg://tools.approvalMode", "cfg://modelRoles", "cfg://task.perCallModel"]) assert.ok(append.includes(key), key)
  assert.match(append, /batch keys per task/)
  assert.match(append, /plain-file reads/)
  assert.match(append, /web URLs/)
  assert.match(append, /searches and quick read-only checks/)
  assert.match(append, /without retry or fallback/)
  assert.match(append, /No direct reads or `bash` lookups except worker-named skill text\/result evidence/)
  assert.match(append, /worker-named skill text\/result evidence/)
  assert.match(append, /never reread source/)
  assert.match(append, /ceiling, not lookup permission/)
  for (const path of ["/tmp/omp-test.txt", "src/a.ts:1-20"]) {
    assert.deepEqual(decideGate({ tool: "read", input: { path }, agentKind: "main", offFile: { exists: false }, env: {}, now: Date.now() }), { block: false })
  }
})

test("the main rule is in the instructions: writes, edits, tests, builds and merges go to a subagent", () => {
  assert.match(append, /writes, edits, tests, builds and merges? (all )?go to a subagent/i)
})

// The main session's lookup and skill rules live in APPEND_SYSTEM.md and the orchestrator text it imports, not in AGENTS.md.
test("the orchestrator and APPEND_SYSTEM text agree: delegate reads, searches and directories not", () => {
  const orch = readFileSync(join(root, "agents", "orchestrator.md"), "utf8")
  assert.match(append, /^@agents\/orchestrator\.md$/m)
  assert.match(orch, /Before any lookup or inspection, delegate it/)
  assert.match(append, /Before any lookup, even a single named path, delegate to a lookup agent/)
  assert.match(orch, /worker-named result files/)
  assert.match(append, /worker-named result file/)
  for (const text of [orch, append]) {
    assert.match(text, /role is unavailable/i)
    assert.match(text, /LOOKUP is denied by a gate.*without retry.*fallback/i)
  }
})

test("skill reads are delegated by the main session but direct for subagents", () => {
  const orch = readFileSync(join(root, "agents", "orchestrator.md"), "utf8")
  assert.match(append, /write full VERBATIM text with write-capable `sonic` to a worker-named result file, then read it before acting/i)
  assert.match(append, /subagents read skills directly/i)
  assert.match(orch, /write full VERBATIM skill text to a worker-named result file, then read it before acting/i)
  assert.match(orch, /subagents read skills directly/i)
})

test("the refusal for a Model reason glued to a sentence names the own-line rule", async () => {
  const glued = `${example.tasks[0].task.split("\n\nModel reason")[0]} Model reason: a small agent cannot judge this change.\n\nDone when:\n- x`
  const r = await task(withItem({ task: glued }))
  assert.equal(r?.block, true)
  assert.match(r.reason, /Model reason:/)
  assert.match(r.reason, /on its own line, not at the end of another sentence/)
  assert.match(r.reason, /at least four words/)
})

// --- one refusal lists every problem; the documented examples are valid as written ---
const small = new Set(["codebase-locator", "Explore", "scout", "sonic", "check"])
const examples = [...append.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]))

test("every documented task example passes the real validators, and one covers a non-small agent", async () => {
  assert.ok(examples.length >= 1)
  for (const ex of examples) assert.equal(await task(ex), undefined, JSON.stringify(ex).slice(0, 80))
  const big = examples.flatMap((ex) => ex.tasks).find((t) => !small.has(t.agent))
  assert.ok(big, "an example names a non-small agent")
  assert.match(big.task, /^Model reason: \S+(?: \S+){3,}/m)
  assert.match(big.task, /^Done when:$/m)
  assert.equal("steps" in big, false)
})

test("the instructions say an item uses task or steps, never both", () => {
  assert.match(append, /`task` or `steps`, never both/)
})

test("one refusal lists every problem of the call, with the line to add", async () => {
  const body = "Fix it.\n\nDone when:\n- ok"
  const r = await task({ i: "x", context: "shared", tasks: [
    { agent: "executor", task: body },
    { agent: "executor", task: body, steps: [body] },
    { agent: "executor" },
    { agent: "executor", task: `${body}\n\nModel reason: a small agent cannot judge this change.` },
  ] })
  assert.equal(r?.block, true)
  for (const n of [1, 2, 3]) assert.match(r.reason, new RegExp(`item ${n} `), `item ${n} named`)
  assert.doesNotMatch(r.reason, /item 4 /)
  assert.match(r.reason, /item 1 .*Model reason:/)
  assert.match(r.reason, /Model reason: <why a small agent cannot do this>/)
  assert.match(r.reason, /item 2 .*`task`.*`steps`/)
  assert.match(r.reason, /item 3 .*`task`.*`steps`/)
  const batch = await task({ i: "x", tasks: [{ agent: "executor", task: body }] })
  assert.match(batch.reason, /shared `context`/)
  assert.match(batch.reason, /Model reason:/)
})

test("the set of refused and accepted calls is unchanged", async () => {
  const body = "Fix it.\n\nDone when:\n- ok"
  const why = "Model reason: a small agent cannot judge this change."
  const ok = { agent: "executor", task: `${body}\n\n${why}` }
  const cases = [
    ["valid executor", { context: "c", tasks: [ok] }, false],
    ["reason in context", { context: `c\n${why}`, tasks: [{ agent: "executor", task: body }] }, false],
    ["flat valid", ok, false],
    ["steps valid", { agent: "executor", steps: [why, body] }, false],
    ["small agent, no reason", { context: "c", tasks: [{ agent: "sonic", task: body }] }, false],
    ["no reason", { context: "c", tasks: [{ agent: "executor", task: body }] }, true],
    ["glued reason", { context: "c", tasks: [{ agent: "executor", task: `Fix it. ${why}\n\nDone when:\n- ok` }] }, true],
    ["placeholder reason", { context: "c", tasks: [{ agent: "executor", task: `${body}\nModel reason: <why>` }] }, true],
    ["task and steps", { context: "c", tasks: [{ ...ok, steps: [body] }] }, true],
    ["neither task nor steps", { context: "c", tasks: [{ agent: "sonic" }] }, true],
    ["empty steps", { context: "c", tasks: [{ agent: "sonic", steps: [] }] }, true],
    ["batch without context", { tasks: [ok] }, true],
    ["top-level model in a batch", { context: "c", model: "x", tasks: [ok] }, true],
    ["per-call model", { context: "c", tasks: [{ ...ok, model: "x" }] }, true],
    ["unknown agent", { context: "c", tasks: [{ agent: "nope", task: body }] }, true],
    ["missing agent", { context: "c", tasks: [{ task: body }] }, true],
    ["flat mixed with tasks", { ...ok, context: "c", tasks: [ok] }, true],
    ["missing Done when", { context: "c", tasks: [{ agent: "executor", task: `Fix it.\n\n${why}` }] }, true],
  ]
  for (const [name, input, refused] of cases) assert.equal((await task(input))?.block === true, refused, name)
})

test("a flat call with a non-string context is refused with that one problem, worded exactly", async () => {
  const r = await task({ agent: "sonic", context: 5, task: "Look.\n\nDone when:\n- reported" })
  assert.equal(r?.block, true)
  assert.equal(r.reason, "[claude-hook-bridge] Task call: has a `context` that is not a string")
})

test("a single problem is refused with its exact text, not the several-problems wrapper", async () => {
  const body = "Fix it.\n\nDone when:\n- ok"
  const r = await task({ i: "x", context: "shared", tasks: [{ agent: "executor", task: body }] })
  assert.equal(r.reason, "[claude-hook-bridge] Task call: item 1 for agent `executor` needs a `Model reason:` line explaining why a small agent is insufficient. Add it on its own line, not at the end of another sentence, in that item's `task` or the shared `context`: `Model reason: <why a small agent cannot do this>` (replace the placeholder with a real reason of at least four words; no placeholders or fenced examples).")
})

test("lookup lists exclude the analyzer and claim no free route; check is verification only; the hint agrees", () => {
  const orch = readFileSync(join(root, "agents", "orchestrator.md"), "utf8")
  const adapter = readFileSync(join(root, "AGENTS.md"), "utf8")
  const rules = readFileSync(join(root, "RULES.md"), "utf8")
  const readme = readFileSync(join(root, "README.md"), "utf8")
  const lookupLines = (text) => text.split("\n").filter((l) => /lookup agent/i.test(l))
  for (const [name, text] of [["APPEND_SYSTEM", append], ["orchestrator", orch], ["README", readme]]) {
    assert.ok(lookupLines(text).length > 0, name)
    for (const l of lookupLines(text)) assert.doesNotMatch(l, /codebase-analyzer\W*(for|:)\s*how code works/, name)
  }
  assert.doesNotMatch(append, /codebase-analyzer`: how code works/)
  for (const text of [orch, adapter, rules, append, SEARCH_HELP]) assert.doesNotMatch(text, /free-first|paid fallback/i)
  for (const text of [adapter, rules]) assert.doesNotMatch(text, /codebase-analyzer\W*(for|:)\s*how code works/)
  assert.doesNotMatch(readme, /free-first small/)
  assert.match(orch, /\| How code works[^|]*Model reason[^|]*\| `codebase-analyzer` \|/)
  assert.match(append, /`check`: verification only/)
  assert.match(SEARCH_HELP, /even a single named path/)
  assert.match(SEARCH_HELP, /`scout` or `sonic`/)
  assert.doesNotMatch(SEARCH_HELP, /codebase-analyzer/)
  assert.doesNotMatch(SEARCH_HELP, /read a file only to check/)
})

test("ordinary replies are answered directly; reply-drafter and /expand are opt-in", () => {
  const rule = append.split("\n").find((l) => l.startsWith("**Ordinary replies:**"))
  assert.match(rule, /answer directly/)
  assert.match(rule, /at most 1000 characters/)
  assert.match(rule, /never send a bare marker/)
  assert.match(rule, /`reply-drafter` and `\/expand` are opt-in/)
  assert.doesNotMatch(append, /delegate\s+to\s+blocking\s+`reply-drafter`/i)
  assert.match(readFileSync(join(root, "agents/reply-drafter.md"), "utf8"), /^description: 'Opt-in: .*only when JC asks/m)
})

test("general-purpose loads no MCP servers", () => {
  assert.match(readFileSync(join(root, "agents/general-purpose.md"), "utf8").split("\n---\n")[0], /^mcp: none$/m)
})

test("the refusals and the rules agree: delegate the lookup, never reread source", () => {
  const gate = (tool, input) => decideGate({ tool, input, agentKind: "main", offFile: { exists: false }, env: {}, now: Date.now() })
  for (const path of ["cfg://modelRoles", "https://example.com/x"]) {
    const r = gate("read", { path })
    assert.equal(r.block, true, path)
    assert.match(r.reason, /`scout` or `sonic`/, path)
    assert.match(r.reason, /Do not retry this read in the main session/, path)
    assert.match(r.reason, /delegating it is the next step/, path)
    assert.doesNotMatch(r.reason, /executor|reads plain file paths/, path)
  }
  assert.match(gate("edit", { path: "a" }).reason, /usually the executor agent/)
  assert.match(SEARCH_HELP, /Do not retry this search in the main session/)
  assert.match(SEARCH_HELP, /delegating it is the next step/)
  for (const text of [SEARCH_HELP, append]) {
    assert.match(text, /worker-named skill text\/result evidence files and hand-backs/)
    assert.match(text, /never reread source/)
    assert.doesNotMatch(text, /a path a worker named/)
  }
  assert.match(readFileSync(join(root, "agents", "orchestrator.md"), "utf8"), /delegated LOOKUP is denied by a gate/)
  assert.match(append, /delegated LOOKUP is denied by a gate/)
})

test("AGENTS.md holds omp's own rules, imports only the private file, and names a count command the gate allows", () => {
  const agents = readFileSync(join(root, "AGENTS.md"), "utf8")
  assert.deepEqual(agents.split("\n").filter((l) => /^@/.test(l)), ["@~/.claude/omp/private-main.md"])
  assert.doesNotMatch(agents, /@~\/\.claude\/CLAUDE\.md/)
  const command = /`(wc -m local:\/\/[^`]+)`/.exec(agents)?.[1]
  assert.ok(command, "the reply rule names the count command")
  assert.deepEqual(decideGate({ tool: "bash", input: { command }, agentKind: "main", offFile: { exists: false }, env: {}, now: Date.now() }), { block: false })
})
