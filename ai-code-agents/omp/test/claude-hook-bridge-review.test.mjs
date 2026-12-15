// Review fixes for the bridge, through the handlers makeExtension registers, with the real Claude hook
// scripts under a temp HOME, a temp cache dir and temp git repos: several paths in one string, apply_patch
// through bash, the lsp tool, read offset/limit, looser edit headers, retry of the start context, the
// warning fallback without a UI, and the hand-back count keyed per session.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(ompRoot, "extensions/claude-hook-bridge/bridge.ts"))
const { runChain } = await import(join(ompRoot, "extensions/claude-hook-bridge/run.ts"))
const { textTargets } = await import(join(ompRoot, "extensions/delegate-gate/decide.ts"))

const home = realpathSync(mkdtempSync(join(tmpdir(), "bridge-review-")))
mkdirSync(join(home, ".claude"))
const cache = join(home, "cache")
mkdirSync(cache)
const primary = join(home, "primary")
const linked = join(home, "linked")
mkdirSync(primary)
const env = { ...process.env, HOME: home, XDG_CACHE_HOME: cache, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", PUBLIC_TEXT_GATE_NO_NETWORK: "1" }
for (const k of Object.keys(env)) if (/^(CLAUDE_|OMP_|CLOCK_REMINDER)/.test(k)) delete env[k]
const git = (...a) => execFileSync("git", a, { cwd: primary, env })
git("init", "-q", "-b", "main")
git("config", "user.name", "t")
git("config", "user.email", "t@example.invalid")
writeFileSync(join(primary, "a.txt"), "a\n")
git("add", "a.txt")
git("commit", "-q", "-m", "init")
git("worktree", "add", "-q", "-b", "feature", linked)
test.after(() => rmSync(home, { recursive: true, force: true }))

const big = join(home, "big.txt")
writeFileSync(big, Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n") + "\n")
const small = join(home, "small.txt")
writeFileSync(small, "small\n")
const bigSemi = join(home, "x;y.txt")
writeFileSync(bigSemi, Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n") + "\n")
const linkedSemi = join(linked, "l;p.ts")
writeFileSync(linkedSemi, "x\n")

let n = 0
function setup(deps = {}, { cwd = linked, kind = "main", sid = `rev-${++n}`, agentId = "m", hasUI = true } = {}) {
  const handlers = {}
  const notes = []
  const calls = []
  const wrap = (fn) => (o) => (calls.push(o), fn(o))
  makeExtension({ env: {}, scriptEnv: env, ...deps, runEvent: wrap(deps.runEvent ?? ((o) => runChain(o))) , runTool: wrap(deps.runTool ?? ((o) => runChain(o))) })({ on: (e, fn) => (handlers[e] = fn) })
  const ctx = { cwd, hasUI, ui: { notify: (m, l) => notes.push({ m, l }) }, agent: { kind, id: agentId, name: kind === "sub" ? "executor" : "main" }, sessionManager: { getSessionId: () => sid } }
  const call = (toolName, input) => handlers.tool_call({ toolName, input }, ctx)
  const prompt = (text) => handlers.before_agent_start({ type: "before_agent_start", reason: "prompt", prompt: text, systemPrompt: [] }, ctx)
  return { handlers, notes, calls, ctx, call, prompt, sid }
}
const blocked = (r) => r?.block === true
const fakeClaude = (files) => {
  const root = mkdtempSync(join(home, "fake-claude-"))
  mkdirSync(join(root, "local-hooks"))
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(root, "local-hooks", name), body)
    chmodSync(join(root, "local-hooks", name), 0o755)
  }
  return root
}

// --- 1. several paths in one string ---
test("read: a ; list naming a huge file is judged part by part", async () => {
  const t = setup()
  const r = await t.call("read", { path: `${small};${big}` })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /read-size-gate\.sh/)
  assert.equal(blocked(await t.call("read", { path: `${small}, ${big}` })), true, "comma")
  assert.equal(blocked(await t.call("read", { path: `${small} ${big}` })), true, "whitespace")
  assert.equal(await t.call("read", { path: `${small};${big}:10-60` }), undefined, "a bounded range on a part passes")
  assert.equal(await t.call("read", { path: `${small};${small}` }), undefined)
})

test("read: a file that really exists under the literal name is judged whole, not split", async () => {
  const t = setup()
  assert.equal(blocked(await t.call("read", { path: bigSemi })), true, "the big file named x;y.txt is judged as itself")
  assert.equal(await t.call("read", { path: linkedSemi }), undefined)
})

test("ast_edit: ; , whitespace and brace lists are judged part by part", async () => {
  const t = setup()
  for (const paths of [[`${linked}/a.ts;${primary}/b.ts`], [`${linked}/a.ts,${primary}/b.ts`], [`${linked}/a.ts ${primary}/b.ts`], [`{${linked}/a.ts,${primary}/b.ts}`]]) {
    const r = await t.call("ast_edit", { ops: [{ pat: "a", out: "b" }], paths })
    assert.equal(blocked(r), true, JSON.stringify(paths))
    assert.match(r.reason, /worktree-gate\.sh/)
  }
  assert.equal(await t.call("ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [`${linked}/a.ts;${linked}/b.ts`] }), undefined)
  assert.equal(await t.call("ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [linkedSemi] }), undefined, "an existing literal name is not split")
})

// --- 2. delegate-reminder is not bridged; the tool card is Claude-only text ---
test("prompts do not run delegate-reminder, and a subagent's start context has no Claude tool card", async () => {
  const t = setup({}, { cwd: linked })
  const r = await t.prompt("hello")
  assert.doesNotMatch(String(r?.message?.content), /Delegation mode|Agent tool/)
  assert.ok(!t.calls.some((c) => c.steps?.some((s) => s.script.file === "delegate-reminder.sh")))
  const sub = setup({}, { kind: "sub", agentId: "a-card" })
  const s = String((await sub.prompt("go"))?.message?.content)
  assert.match(s, /Acceptance check/)
  assert.doesNotMatch(s, /Tool card|case-sensitive|ToolSearch/)
})

// --- 3a. apply_patch through bash ---
const patch = (file, body = "-a\n+b") => `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: ${file}\n@@\n${body}\n*** End Patch\nEOF`
test("bash: an apply_patch heredoc is judged as a file edit of the patched paths", async () => {
  const t = setup()
  const r = await t.call("bash", { command: patch(join(primary, "a.txt")) })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /worktree-gate\.sh/)
  assert.equal(await t.call("bash", { command: patch(join(linked, "a.txt")) }), undefined)
  const moved = `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: ${join(linked, "a.txt")}\n*** Move to: ${join(primary, "z.txt")}\n@@\n-a\n+b\n*** End Patch\nEOF`
  assert.equal(blocked(await t.call("bash", { command: moved })), true)
  assert.equal(blocked(await t.call("bash", { command: `apply_patch '*** Begin Patch\n*** Add File: ${join(primary, "n.txt")}\n+x\n*** End Patch'` })), true, "single-quoted form")
})

test("bash: an apply_patch whose patch cannot be parsed is blocked; other commands are untouched", async () => {
  const t = setup()
  const r = await t.call("bash", { command: "apply_patch <<'EOF'\nnot a patch at all\nEOF" })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /apply_patch/)
  assert.equal(blocked(await t.call("bash", { command: "apply_patch" })), true, "bare apply_patch: omp refuses it, and so does the bridge")
  assert.equal(await t.call("bash", { command: "echo apply_patch is a tool" }), undefined)
})

// --- 3b. lsp ---
test("lsp: edit-applying actions run the file gates on the file, its destination and the project root", async () => {
  const p = setup({}, { cwd: primary })
  const rn = await p.call("lsp", { action: "rename", file: "a.txt", line: 1, new_name: "b" })
  assert.equal(blocked(rn), true)
  assert.match(rn.reason, /worktree-gate\.sh/)
  const l = setup({}, { cwd: linked })
  assert.equal(await l.call("lsp", { action: "rename", file: "a.txt", line: 1, new_name: "b" }), undefined, "file and root both in the linked worktree")
  assert.equal(blocked(await l.call("lsp", { action: "rename", file: join(primary, "a.txt"), line: 1, new_name: "b" })), true)
  assert.equal(blocked(await p.call("lsp", { action: "rename", new_name: "b" })), true, "no file: the project root is judged")
  assert.equal(blocked(await p.call("lsp", { action: "code_actions", file: "a.txt", line: 1, apply: true, query: "fix" })), true)
  assert.equal(blocked(await l.call("lsp", { action: "rename_file", file: "a.txt", new_name: join(primary, "moved.txt") })), true, "destination")
  assert.equal(await l.call("lsp", { action: "rename_file", file: "a.txt", new_name: "b.txt" }), undefined)
})

test("lsp: read-only actions and previews run no script", async () => {
  const t = setup({}, { cwd: primary })
  const before = t.calls.length
  for (const input of [{ action: "diagnostics", file: "a.txt" }, { action: "definition", file: "a.txt", line: 1 }, { action: "references", file: "a.txt", line: 1 }, { action: "hover", file: "a.txt", line: 1 }, { action: "symbols", file: "a.txt" }, { action: "status" }, { action: "rename", file: "a.txt", line: 1, new_name: "b", apply: false }, { action: "code_actions", file: "a.txt", line: 1 }, { action: "rename_file", file: "a.txt", new_name: "b.txt", apply: false }, { action: "request", query: "x/y" }]) {
    assert.equal(await t.call("lsp", input), undefined, JSON.stringify(input))
  }
  assert.equal(t.calls.length, before)
})

// --- 3c. github and gitlab have no merge operation, but their write operations skip the bash gates: blocked ---
test("github and gitlab write operations are blocked without a script run; reads pass", async () => {
  const t = setup({}, { cwd: primary })
  for (const [tool, input] of [["github", { op: "pr_update", pr: "1", state: "closed" }], ["gitlab", { op: "mr_update", mr: "1", squash: true }]]) assert.equal((await t.call(tool, input))?.block, true)
  for (const [tool, input] of [["github", { op: "search_prs", query: "x" }], ["gitlab", { op: "pipeline_view", pipeline: "1" }]]) assert.equal(await t.call(tool, input), undefined)
  assert.equal(t.calls.length, 0)
})

// --- 4. read offset and limit ---
test("read: offset and limit are translated into the range the size gate judges", async () => {
  const t = setup()
  assert.equal(await t.call("read", { path: big, offset: 10, limit: 50 }), undefined)
  assert.equal(await t.call("read", { path: big, limit: 50 }), undefined)
  assert.equal(await t.call("read", { path: big, offset: "10", limit: "50" }), undefined, "numeric strings")
  assert.equal(await t.call("read", { path: big, offset: -40 }), undefined, "a tail")
  assert.equal(blocked(await t.call("read", { path: big, offset: 10 })), true, "open-ended")
  assert.equal(blocked(await t.call("read", { path: big, offset: 1, limit: 400 })), true, "too big a range")
  assert.equal(blocked(await t.call("read", { path: big })), true)
  assert.equal(blocked(await t.call("read", { path: big, offset: "all" })), true, "unreadable values: judged unbounded")
  assert.equal(blocked(await t.call("read", { path: big, offset: 1, mystery: 1 })), true, "other extra arguments stay refused")
})

// --- 5. edit headers as omp reads them ---
test("edit text: `#  path` (any run of spaces) and an untagged [path] header name their file", async () => {
  assert.deepEqual(textTargets("#  /r/a.ts\n- x\n"), ["/r/a.ts"])
  assert.deepEqual(textTargets("[/r/a.ts]\nbody\n"), ["/r/a.ts"])
  assert.deepEqual(textTargets("[/r/a.ts#AB12]\nbody\n[plain]\n"), ["/r/a.ts"], "once a tagged header opens it, a bare [x] line is body")
  const t = setup()
  for (const input of [`[${primary}/a.txt]\n+x\n`, `#  ${primary}/a.txt\n- change\n`]) {
    const r = await t.call("edit", { input })
    assert.equal(blocked(r), true)
    assert.match(r.reason, /worktree-gate\.sh/, input)
  }
  assert.equal(await t.call("edit", { input: `[${linked}/a.txt]\n+x\n` }), undefined)
})

// --- 6. start context retried, warnings without a UI ---
const counting = (file, okFrom) =>
  `#!/usr/bin/env bash\ncat >/dev/null\nn=$(( $(cat ${file} 2>/dev/null || echo 0) + 1 )); echo $n > ${file}\n[ "$n" -lt ${okFrom} ] && exit 1\necho '{"hookSpecificOutput":{"additionalContext":"START CONTEXT"}}'\n`
test("start context: a failed start script is retried on the next prompt, then given once it works", async () => {
  const counter = join(home, "start-count-1")
  const t = setup({ claudeDir: fakeClaude({ "context-docs-start.sh": counting(counter, 2), "clock-reminder.sh": "#!/usr/bin/env bash\ncat >/dev/null\n" }) })
  assert.equal(await t.prompt("one"), undefined)
  assert.match(String((await t.prompt("two"))?.message?.content), /START CONTEXT/)
  assert.equal(await t.prompt("three"), undefined, "given once")
  assert.equal(readFileSync(counter, "utf8").trim(), "2")
})

test("start context: a script that keeps failing is tried a limited number of times", async () => {
  const counter = join(home, "start-count-2")
  const t = setup({ claudeDir: fakeClaude({ "context-docs-start.sh": counting(counter, 99) }) })
  for (let i = 0; i < 8; i++) await t.prompt(`p${i}`)
  assert.equal(readFileSync(counter, "utf8").trim(), "3")
})

test("warnings without a UI go to stderr for the main session, never from a subagent", async () => {
  const written = []
  const orig = process.stderr.write
  process.stderr.write = (s) => (written.push(String(s)), true)
  try {
    const main = setup({ claudeDir: fakeClaude({ "reply-cap-prompt.sh": "#!/usr/bin/env bash\nexit 5\n" }) }, { hasUI: false })
    await main.prompt("hi")
    const sub = setup({ claudeDir: fakeClaude({ "context-docs-start.sh": "#!/usr/bin/env bash\nexit 5\n" }) }, { hasUI: false, kind: "sub", agentId: "a-w" })
    await sub.prompt("hi")
  } finally {
    process.stderr.write = orig
  }
  assert.ok(written.some((w) => /claude-hook-bridge warning.*reply-cap-prompt\.sh/.test(w)))
  assert.ok(!written.some((w) => /context-docs-start\.sh/.test(w)), "a subagent runs inside the parent's terminal UI")
})

// --- 7. hand-back count is per session ---
test("hand-back: a stale send-back count left by an earlier session with the same agent id does not skip the check", async () => {
  mkdirSync(join(cache, "claude-hooks"), { recursive: true })
  writeFileSync(join(cache, "claude-hooks", "handback-0-Explore.state"), "2")
  const t = setup({}, { kind: "sub", agentId: "0-Explore" })
  const r = await t.call("yield", { data: "no section here" })
  assert.equal(blocked(r), true)
  const payload = t.calls.at(-1).steps[0].payloads[0]
  assert.match(payload.agent_id, new RegExp(t.sid))
  assert.match(payload.agent_id, /0-Explore/)
})
