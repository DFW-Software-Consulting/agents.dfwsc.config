// Pure mapping from an omp tool call to the Claude-shaped payloads the bridge sends (plan.ts), plus
// the manifest's per-tool script lists.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const bridge = join(ompRoot, "extensions/claude-hook-bridge")
const { gatedKinds, planToolCall } = await import(join(bridge, "plan.ts"))
const { SCRIPTS, scriptsFor } = await import(join(bridge, "manifest.ts"))

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "bridge-plan-")))
test.after(() => rmSync(tmp, { recursive: true, force: true }))
mkdirSync(join(tmp, "d"))
writeFileSync(join(tmp, "f.txt"), "x\n")
writeFileSync(join(tmp, "g:1.txt"), "x\n")
const home = join(tmp, "home")
const taskRouting = { agents: [{ name: "Explore", model: ["@small"] }], modelRoles: { small: "anthropic/claude-haiku-5-5" } }
const plan = (toolName, input, over = {}) => planToolCall({ toolName, input, cwd: tmp, home, sessionId: "s1", agent: { kind: "main" }, taskRouting, ...over })
const files = (p) => p.steps.map((s) => s.script.file)
const payloads = (p, file) => p.steps.find((s) => s.script.file === file).payloads

test("gatedKinds maps omp tool names to the gate kinds", () => {
  const k = gatedKinds
  assert.deepEqual([k("bash"), k("write"), k("edit"), k("ast_edit"), k("read"), k("task")], [["bash"], ["file-write"], ["file-write"], ["file-write"], ["read"], ["task"]])
  assert.deepEqual(k("mcp__supabase_execute_sql"), ["mcp-sql"])
  assert.deepEqual(k("mcp__supabase__apply_migration"), ["mcp-sql"])
  assert.deepEqual(k("mcp__gmail_send_email"), ["mcp-mail"])
  assert.deepEqual(k("mcp__gmail_create_draft"), ["mcp-mail"])
  assert.deepEqual(k("grep"), ["secret-path"])
  assert.deepEqual(k("ast_grep"), ["secret-path"])
  for (const t of ["glob", "todo", "mcp__supabase_list_tables", "mcp__gmail_search_threads", "", undefined]) assert.deepEqual(k(t), [], String(t))
})

test("manifest: scripts per kind, in the bridge's order", () => {
  const names = (kind) => scriptsFor(kind).map((s) => s.file)
  assert.deepEqual(names("file-write"), ["worktree-gate.sh", "merge-gate.sh"])
  assert.deepEqual(names("read"), ["read-size-gate.sh"])
  assert.deepEqual(names("task"), ["require-acceptance-criteria.sh"])
  assert.deepEqual(names("mcp-sql"), ["shared-db-write-gate.sh"])
  assert.deepEqual(names("mcp-mail"), ["no-google-url-redirect.sh"])
  assert.deepEqual(names("bash"), ["delegate-gate.sh", "git-guard.sh", "commit-gate.sh", "pr-gate.sh", "checks-gate.sh", "public-repo-text-gate.sh", "worktree-gate.sh", "no-agent-mention.py", "merge-gate.sh", "no-google-url-redirect.sh"])
  assert.ok(!SCRIPTS.some((s) => s.file === "require-agent-model.sh"), "OMP uses its native routing gate, not Claude's per-call model gate")
  assert.deepEqual(SCRIPTS.filter((s) => s.file === "delegate-gate.sh").map((s) => s.kinds), [["bash"]], "the delegate gate is bridged for bash only (second layer for the main agent)")
})

test("write: one payload with the Claude Write shape, absolute path, session fields", () => {
  const p = plan("write", { path: "f.txt", content: "SECRET BODY" })
  assert.equal(p.kind, "run")
  assert.deepEqual(files(p), ["worktree-gate.sh", "merge-gate.sh"])
  assert.deepEqual(payloads(p, "worktree-gate.sh"), [{ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(tmp, "f.txt") }, session_id: "s1" }])
})

test("edit: path, derived paths, edits[].rename and every text header become targets, once each", () => {
  const p = plan("edit", { path: "a.txt", paths: ["a.txt", "b.txt"], edits: [{ op: "update", rename: "c.txt" }], input: `[d.txt#ABCD]\n\n@@:open e.txt\n*** Move to: f.txt\n` })
  const got = payloads(p, "worktree-gate.sh").map((x) => x.tool_input.file_path.slice(tmp.length + 1))
  assert.deepEqual(got.sort(), ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "f.txt"])
  assert.ok(payloads(p, "worktree-gate.sh").every((x) => x.tool_name === "Edit" && !("command" in x.tool_input)))
})

test("edit: replace and patch modes need only path; hashline uses the [PATH#TAG] header", () => {
  assert.equal(plan("edit", { path: "f.txt", old_string: "a", new_string: "b" }).kind, "run")
  assert.equal(plan("edit", { path: "f.txt", edits: [{ op: "update", diff: "@@" }] }).kind, "run")
  assert.equal(plan("edit", { input: "[f.txt#AB12]\n1ab|x\n" }).kind, "run")
})

test("file targets: internal URLs are skipped; file:// and ~ and @ and a stray colon are resolved like omp does", () => {
  assert.equal(plan("write", { path: "local://PLAN.md", content: "" }).kind, "skip")
  assert.equal(plan("write", { path: "agent://x/y", content: "" }).kind, "skip")
  const t = (path) => payloads(plan("write", { path, content: "" }), "worktree-gate.sh")[0].tool_input.file_path
  assert.equal(t(`file://${join(tmp, "f.txt")}`), join(tmp, "f.txt"))
  assert.equal(t("~/x.txt"), join(home, "x.txt"))
  assert.equal(t("@~/x.txt"), join(home, "x.txt"))
  assert.equal(t(`:${join(tmp, "f.txt")}`), join(tmp, "f.txt"))
  assert.equal(t("../x.txt"), join(dirname(tmp), "x.txt"))
  assert.equal(t("[f.txt#AB12]"), join(tmp, "f.txt"))
})

test("a mix of internal and disk targets judges only the disk ones", () => {
  const p = plan("ast_edit", { ops: [{ pat: "a", out: "b" }], paths: ["local://x", "f.txt"] })
  assert.equal(payloads(p, "worktree-gate.sh").length, 1)
})

test("read: a line range becomes the limit the read gate understands", () => {
  const lim = (path) => payloads(plan("read", { path }), "read-size-gate.sh")[0].tool_input
  assert.deepEqual(lim("f.txt"), { file_path: join(tmp, "f.txt") })
  assert.deepEqual(lim("f.txt:10-60"), { file_path: join(tmp, "f.txt"), limit: 51 })
  assert.deepEqual(lim("f.txt:L10-L19"), { file_path: join(tmp, "f.txt"), limit: 10 })
  assert.deepEqual(lim("f.txt:100+50"), { file_path: join(tmp, "f.txt"), limit: 50 })
  assert.deepEqual(lim("f.txt:-40"), { file_path: join(tmp, "f.txt"), limit: 40 })
  assert.deepEqual(lim("f.txt:5-10,20-30"), { file_path: join(tmp, "f.txt"), limit: 17 })
  assert.deepEqual(lim("f.txt:1-12,-15"), { file_path: join(tmp, "f.txt"), limit: 27 })
  assert.deepEqual(lim("f.txt:raw:1-50"), { file_path: join(tmp, "f.txt"), limit: 50 })
  assert.deepEqual(lim("f.txt:17:raw"), { file_path: join(tmp, "f.txt"), limit: 1 })
})

test("read: open-ended ranges and keyword selectors carry no limit; a literal name wins over a selector", () => {
  const lim = (path) => payloads(plan("read", { path }), "read-size-gate.sh")[0].tool_input
  for (const path of ["f.txt:10-", "f.txt:10..", "f.txt:10", "f.txt:raw", "f.txt:conflicts", "f.txt:1-5,10-"]) assert.deepEqual(lim(path), { file_path: join(tmp, "f.txt") }, path)
  assert.deepEqual(lim("g:1.txt"), { file_path: join(tmp, "g:1.txt") })
})

test("read: internal URLs, web URLs, directories and members that are not files are not judged as files", () => {
  for (const path of ["omp://tools/read.md", "local://a", "https://example.com/a", "www.example.com/a"]) assert.equal(plan("read", { path }).kind, "skip", path)
  // A directory or a missing file still goes to the script, which allows it.
  assert.equal(plan("read", { path: "d" }).kind, "run")
})

test("read: input other than a lone string path cannot be judged", () => {
  for (const input of [undefined, null, {}, { path: 5 }, { path: "" }, { path: "f.txt", start_line: 5 }, { path: "f.txt", mystery: 1 }]) assert.equal(plan("read", input).kind, "block", JSON.stringify(input))
})

test("task: one unit per task, brief = shared context + task, agent from the item", () => {
  const p = plan("task", { context: "CTX", tasks: [{ task: "A", agent: "Explore" }, { steps: ["B1", "B2"], agent: "Explore" }] })
  assert.deepEqual(files(p), ["require-acceptance-criteria.sh"])
  assert.deepEqual(
    payloads(p, "require-acceptance-criteria.sh").map((x) => x.tool_input),
    [{ prompt: "CTX\n\nA", subagent_type: "Explore" }, { prompt: "CTX\n\nB1\nB2", subagent_type: "Explore" }],
  )
  assert.ok(payloads(p, "require-acceptance-criteria.sh").every((x) => x.tool_name === "Task" && !("model" in x.tool_input)))
})

test("task: a subagent's call carries agent_id and agent_type", () => {
  const p = plan("task", { agent: "Explore", task: "A" }, { agent: { kind: "sub", id: "a1", name: "executor" } })
  const x = payloads(p, "require-acceptance-criteria.sh")[0]
  assert.equal(x.agent_id, "a1")
  assert.equal(x.agent_type, "executor")
})

test("mcp: the SQL tool's omp name becomes the Claude name the script matches; the input passes through", () => {
  const input = { project_id: "p", query: "select 1" }
  const x = payloads(plan("mcp__supabase_execute_sql", input), "shared-db-write-gate.sh")[0]
  assert.equal(x.tool_name, "mcp__supabase__execute_sql")
  assert.deepEqual(x.tool_input, input)
  assert.equal(payloads(plan("mcp__supabase__apply_migration", input), "shared-db-write-gate.sh")[0].tool_name, "mcp__supabase__apply_migration")
  assert.equal(payloads(plan("mcp__gmail_send_email", { body: "x" }), "no-google-url-redirect.sh")[0].tool_name, "mcp__gmail_send_email")
})

test("ungated tools plan to skip", () => {
  assert.equal(plan("grep", { pattern: "x" }).kind, "skip")
  assert.equal(plan("ast_grep", { pattern: "x" }).kind, "skip")
  assert.equal(plan("mcp__supabase_list_tables", {}).kind, "skip")
})
