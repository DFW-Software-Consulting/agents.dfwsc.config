// Tools the Claude hooks cannot judge are blocked outright: the write-capable github/gitlab operations
// (omp pushes, opens and updates PRs through its own code, not through bash) and the tools that run
// arbitrary commands (eval, debug, ssh). Read operations of github/gitlab stay allowed. Through the
// planner and through the extension's tool_call handler, for the main agent and a subagent.
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { gatedKinds, planToolCall } = await import(join(ompRoot, "extensions/claude-hook-bridge/plan.ts"))
const { makeExtension } = await import(join(ompRoot, "extensions/claude-hook-bridge/bridge.ts"))

const plan = (toolName, input) => planToolCall({ toolName, input, cwd: "/tmp", home: "/tmp/h", sessionId: "s1", agent: { kind: "sub" } })
const spy = { runs: 0 }
const never = async () => (spy.runs++, { block: false, notices: [], warnings: [] })
let handler
makeExtension({ env: {}, run: never, runTool: never })({ on: (e, fn) => e === "tool_call" && (handler = fn) })
const ctx = (kind) => ({ cwd: "/tmp", agent: { kind, id: "a", name: kind }, sessionManager: { getSessionId: () => "s1" } })

const GITHUB_WRITES = ["pr_create", "pr_update", "pr_checkout", "pr_push"]
const GITLAB_WRITES = ["mr_create", "mr_update", "mr_checkout", "mr_push", "mr_note", "mr_discussion_resolve", "job_retry", "ci_lint"]
const GITHUB_READS = ["repo_view", "file_read", "search_issues", "search_prs", "search_code", "search_commits", "search_repos", "run_watch"]
const GITLAB_READS = ["repo_view", "file_read", "issue_view", "mr_discussions", "search_mrs", "search_issues", "search_code", "search_commits", "search_projects", "pipeline_list", "pipeline_view", "pipeline_watch", "job_log"]

for (const kind of ["main", "sub"]) {
  test(`${kind}: write-capable github and gitlab operations are blocked with a pointer to bash`, async () => {
    for (const [tool, ops] of [["github", GITHUB_WRITES], ["gitlab", GITLAB_WRITES]]) {
      for (const op of ops) {
        const r = await handler({ toolName: tool, input: { op } }, ctx(kind))
        assert.equal(r?.block, true, `${tool} ${op}`)
        assert.match(r.reason, /claude-hook-bridge/)
        assert.match(r.reason, /bash/)
        assert.match(r.reason, /gh|git\b/)
      }
    }
  })

  test(`${kind}: read operations of github and gitlab pass`, async () => {
    for (const [tool, ops] of [["github", GITHUB_READS], ["gitlab", GITLAB_READS]]) {
      for (const op of ops) assert.equal(await handler({ toolName: tool, input: { op, repo: "o/r" } }, ctx(kind)), undefined, `${tool} ${op}`)
    }
  })

  test(`${kind}: an unknown, merge-like, missing or malformed operation is blocked`, async () => {
    for (const tool of ["github", "gitlab"]) {
      for (const input of [{ op: "pr_merge" }, { op: "mr_merge" }, { op: "merge" }, { op: "totally_new" }, { op: "PR_PUSH" }, { op: "" }, { op: 7 }, { op: ["pr_push"] }, {}, null, "pr_push", [], undefined]) {
        const r = await handler({ toolName: tool, input }, ctx(kind))
        assert.equal(r?.block, true, `${tool} ${JSON.stringify(input)}`)
      }
    }
  })

  test(`${kind}: eval, debug and ssh are blocked with a pointer to bash`, async () => {
    for (const toolName of ["eval", "debug", "ssh"]) {
      for (const input of [{ code: "1" }, { action: "launch", program: "/bin/sh" }, {}, null, undefined]) {
        const r = await handler({ toolName, input }, ctx(kind))
        assert.equal(r?.block, true, `${toolName} ${JSON.stringify(input)}`)
        assert.match(r.reason, /claude-hook-bridge/)
        assert.match(r.reason, /bash/)
      }
    }
  })
}

test("vibe_spawn and vibe_send are blocked; vibe_wait, vibe_kill and vibe_list are not", async () => {
  for (const kind of ["main", "sub"]) {
    for (const toolName of ["vibe_spawn", "vibe_send"]) {
      const r = await handler({ toolName, input: { cli: "fast", prompt: "x", session: "s", message: "m" } }, ctx(kind))
      assert.equal(r?.block, true, toolName)
      assert.match(r.reason, /worker/)
      assert.match(r.reason, /bash|task/)
    }
    for (const toolName of ["vibe_wait", "vibe_kill", "vibe_list"]) assert.equal(await handler({ toolName, input: {} }, ctx(kind)), undefined, toolName)
  }
})

test("a mounted bash command reaches the same gate under the tool's own name (omp fires tool_call with the tool name and arguments)", async () => {
  // Observed live in omp 19.6.0: `github --op pr_push` and `mcp__<server>_execute_sql --query ..` typed into bash each fire a
  // tool_call named after the tool, so the planner sees them; this pins the names the planner must judge.
  assert.deepEqual(gatedKinds("mcp__fakesql_execute_sql"), ["mcp-sql"])
  assert.equal(plan("github", { op: "pr_push", pr: "1" }).kind, "block")
  assert.equal(plan("mcp__fakesql_execute_sql", { query: "select 1" }).kind, "run")
})

test("planner: blocks are decided without starting any script", async () => {
  assert.equal(plan("github", { op: "pr_push" }).kind, "block")
  assert.equal(plan("gitlab", { op: "mr_push" }).kind, "block")
  assert.equal(plan("eval", { code: "1" }).kind, "block")
  assert.equal(plan("github", { op: "search_prs" }).kind, "skip")
  assert.equal(plan("gitlab", { op: "pipeline_view" }).kind, "skip")
  assert.equal(spy.runs, 0)
})

test("gatedKinds: the tools are covered; other tools stay uncovered", () => {
  for (const t of ["eval", "debug", "ssh", "github", "gitlab"]) assert.notDeepEqual(gatedKinds(t), [], t)
  assert.deepEqual(gatedKinds("grep"), ["secret-path"])
  assert.deepEqual(gatedKinds("ast_grep"), ["secret-path"])
  for (const t of ["glob", "todo", "ask", "wait", "web_search", "browser", "Eval", "mcp__github_search"]) assert.deepEqual(gatedKinds(t), [], t)
})

test("bash, write and task keep their own routes", () => {
  assert.deepEqual(gatedKinds("bash"), ["bash"])
  assert.deepEqual(gatedKinds("write"), ["file-write"])
  assert.deepEqual(gatedKinds("task"), ["task"])
})

test("with the bridge switched off, the notice is given once and the tools are not blocked", async () => {
  let h
  makeExtension({ env: { OMP_HOOK_BRIDGE: "off" }, run: never, runTool: never })({ on: (e, fn) => e === "tool_call" && (h = fn) })
  const r = await h({ toolName: "eval", input: { code: "1" } }, ctx("sub"))
  assert.match(r.additionalContext, /switched off/)
  assert.equal(r.block, undefined)
})
