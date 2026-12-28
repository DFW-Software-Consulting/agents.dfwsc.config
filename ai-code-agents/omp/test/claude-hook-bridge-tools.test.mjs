// The bridge on omp tools other than bash, through the extension's tool_call handler, with the real
// Claude hook scripts under a temp HOME and temp git repos. Per gate: one call that must be blocked
// and one that must pass; plus multi-path and multi-task calls, internal URLs, calls that cannot be
// judged, and a tool no gate covers.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(ompRoot, "extensions/claude-hook-bridge/bridge.ts"))

// Temp HOME with a primary checkout (main branch, one commit) and a linked worktree of it.
const home = realpathSync(mkdtempSync(join(tmpdir(), "bridge-tools-")))
mkdirSync(join(home, ".claude"))
const primary = join(home, "primary")
const linked = join(home, "linked")
mkdirSync(primary)
const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }
for (const k of Object.keys(gitEnv)) if (/^(CLAUDE_|OMP_)/.test(k)) delete gitEnv[k]
const git = (...a) => execFileSync("git", a, { cwd: primary, env: gitEnv })
git("init", "-q", "-b", "main")
git("config", "user.name", "t")
git("config", "user.email", "t@example.invalid")
writeFileSync(join(primary, "a.txt"), "a\n")
git("add", "a.txt")
git("commit", "-q", "-m", "init")
git("worktree", "add", "-q", "-b", "feature", linked)
writeFileSync(join(home, ".claude", "shared-db-gate.conf"), "PROJECT_REFS=sharedref\nSCHEMA=shared\n")
mkdirSync(join(home, "secrets", ".aws"), { recursive: true })
writeFileSync(join(home, "secrets", ".env"), "")
writeFileSync(join(home, "secrets", ".aws", "credentials"), "")
writeFileSync(join(home, "secrets", ".env.example"), "")
writeFileSync(join(home, "secrets", ".env.local"), "")
writeFileSync(join(home, "secrets", ".env.production"), "")
for (const name of [".envrc", ".env~", ".env*", "prod.tfvars.json"]) writeFileSync(join(home, "secrets", name), "")
mkdirSync(join(home, "app", "[id]"), { recursive: true })
writeFileSync(join(home, "app", "[id]", "page.tsx"), "export default function Page() { return null }\n")
mkdirSync(join(home, ".aws"))
writeFileSync(join(home, ".aws", "credentials"), "")
symlinkSync(join(home, "secrets", ".env"), join(home, "secrets", "linked-config"))
symlinkSync(join(home, "secrets"), join(home, "linked-secrets"))
mkdirSync(join(home, "!x"))
writeFileSync(join(home, "!x", ".env"), "")
writeFileSync(join(home, "!x", "safe.txt"), "safe\n")
symlinkSync(join(home, "secrets", ".env"), join(home, "!x", "linked-env"))
test.after(() => rmSync(home, { recursive: true, force: true }))

const scriptEnv = { ...gitEnv, PUBLIC_TEXT_GATE_NO_NETWORK: "1" }
const agents = [
  { name: "Explore", model: ["@sub-small", "@claude-small"] },
  { name: "executor", model: ["@sub-work"] },
]
const baseRoles = {
  "sub-small": "openai-codex/gpt-6-luna",
  "claude-small": "anthropic/claude-haiku-5-5",
  "sub-work": "openai-codex/gpt-6.2-sol",
}
const handlers = (deps = {}) => {
  const events = {}
  makeExtension({ env: {}, scriptEnv, taskRouting: () => ({ agents, modelRoles: baseRoles }), ...deps })({
    on: (event, fn) => (events[event] = fn),
  })
  return events
}
const handler = (deps) => handlers(deps).tool_call
const ctxOf = (cwd, kind = "main") => ({ cwd, agent: { kind, id: kind === "sub" ? "a1" : "m", name: kind === "sub" ? "task" : "main" }, sessionManager: { getSessionId: () => "s1" } })
const call = (toolName, input, cwd = linked, kind = "main") => handler()({ toolName, input }, ctxOf(cwd, kind))
const blocked = (r) => r?.block === true

// --- gate 2 and 1: worktree-gate and merge-gate on every file-writing tool ---
for (const [tool, input] of [
  ["write", { path: join(primary, "new.txt"), content: "x" }],
  ["edit", { path: join(primary, "a.txt"), old_string: "a", new_string: "b" }],
  ["ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [join(primary, "a.txt")] }],
]) {
  test(`worktree gate: ${tool} into the primary checkout is blocked`, async () => {
    const r = await call(tool, input)
    assert.equal(blocked(r), true)
    assert.match(r.reason, /worktree-gate\.sh/)
    assert.match(r.reason, /primary checkout/)
  })
}

test("worktree gate: a write into the linked worktree passes with no warning", async () => {
  const r = await call("write", { path: join(linked, "new.txt"), content: "x" })
  assert.equal(r, undefined)
})

test("a relative path resolves against the session cwd", async () => {
  assert.equal(blocked(await call("write", { path: "rel.txt", content: "x" }, primary)), true)
  assert.equal(await call("write", { path: "rel.txt", content: "x" }, linked), undefined)
})

test("a ~ path is expanded with the scripts' HOME before the gate judges it", async () => {
  assert.equal(blocked(await call("write", { path: "~/primary/tilde.txt", content: "x" })), true)
})

test("merge gate: writing a Claude transcript (.jsonl under projects/) is blocked", async () => {
  const r = await call("write", { path: join(home, ".claude", "projects", "p", "s.jsonl"), content: "{}" })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /merge-gate\.sh/)
})

test("merge gate: a merge on the bash tool is blocked (no approval transcript in omp)", async () => {
  const sha = "a".repeat(40)
  const mergeVerb = ["me", "rge"].join("")
  const r = await call("bash", { command: `gh pr ${mergeVerb} 5 --repo o/r --squash --match-head-commit ${sha}` })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /merge-gate\.sh/)
})

test("merge gate: an ordinary bash command is not affected", async () => {
  assert.equal(await call("bash", { command: "ls" }), undefined)
})

test("a multi-path edit is blocked when only the second path is in the primary checkout", async () => {
  const input = `[${join(linked, "a.txt")}#ABCD]\n1ab|x\n\n[${join(primary, "a.txt")}#ABCD]\n1ab|y\n`
  const r = await call("edit", { input })
  assert.equal(blocked(r), true)
  assert.ok(r.reason.includes(join(primary, "a.txt")), r.reason)
  // The same call with both paths in the linked worktree passes.
  const ok = `[${join(linked, "a.txt")}#ABCD]\n1ab|x\n\n[${join(linked, "b.txt")}#ABCD]\n1ab|y\n`
  assert.equal(await call("edit", { input: ok }), undefined)
})

test("a multi-path edit through the derived `paths` field is judged per path", async () => {
  const r = await call("edit", { paths: [join(linked, "a.txt"), join(primary, "a.txt")], input: "@@:open x\n" })
  assert.equal(blocked(r), true)
})

test("ast_edit judges every entry of paths", async () => {
  const r = await call("ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [join(linked, "a.txt"), join(primary, "a.txt")] })
  assert.equal(blocked(r), true)
  assert.equal(await call("ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [join(linked, "a.txt")] }), undefined)
})

test("an internal URL target is not a file on disk: no file gate judges it", async () => {
  assert.equal(await call("write", { path: "local://PLAN.md", content: "x" }, primary), undefined)
})

// --- gate 5: read-size-gate on read ---
const big = join(home, "big.txt")
writeFileSync(big, Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n") + "\n")
writeFileSync(join(home, "small.txt"), "one\ntwo\n")
writeFileSync(join(home, "odd:name.txt"), Array.from({ length: 500 }, () => "x").join("\n") + "\n")

test("read gate: a whole large file is blocked for the main agent", async () => {
  const r = await call("read", { path: big })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /read-size-gate\.sh/)
})

test("read gate: a bounded line range of a large file passes", async () => {
  assert.equal(await call("read", { path: `${big}:10-60` }), undefined)
  assert.equal(await call("read", { path: `${big}:100+50:raw` }), undefined)
  assert.equal(await call("read", { path: `${big}:-40` }), undefined)
})

test("read gate: an open-ended or oversized range of a large file is still blocked", async () => {
  assert.equal(blocked(await call("read", { path: `${big}:10-` })), true)
  assert.equal(blocked(await call("read", { path: `${big}:1-400` })), true)
  assert.equal(blocked(await call("read", { path: `${big}:raw` })), true)
})

test("read gate: a small file, a subagent, a directory and a missing file pass", async () => {
  assert.equal(await call("read", { path: join(home, "small.txt") }), undefined)
  assert.equal(await call("read", { path: big }, linked, "sub"), undefined)
  assert.equal(await call("read", { path: home }), undefined)
  assert.equal(await call("read", { path: join(home, "nope.txt") }), undefined)
})

test("read gate: a file whose real name ends in a colon suffix is judged by the whole name", async () => {
  assert.equal(blocked(await call("read", { path: join(home, "odd:name.txt") })), true)
})

test("read gate: internal URLs and web URLs are not files on disk and pass", async () => {
  for (const path of ["omp://tools/read.md", "local://PLAN.md", "agent://abc/out", "skill://x/SKILL.md", "https://example.com/x"]) {
    assert.equal(await call("read", { path }), undefined, path)
  }
})

test("a message to a subagent (write to agent://<id>) is not a disk write and passes every bridged hook", async () => {
  assert.equal(await call("write", { i: "Requesting handback", path: "agent://UpstreamSources", content: "Please publish the final handback now." }), undefined)
})

test("read gate: a file:// URL is judged as the file it names", async () => {
  assert.equal(blocked(await call("read", { path: `file://${big}` })), true)
})
test("native secret path guard blocks read selectors, lists, symlinks and subagents", async () => {
  for (const kind of ["main", "sub"]) {
    assert.equal(blocked(await call("read", { path: join(home, "secrets", ".env:1-2") }, linked, kind)), true)
    assert.equal(blocked(await call("read", { path: `${join(home, "secrets", "linked-config")};${join(home, "secrets", ".env.example")}` }, linked, kind)), true)
    for (const name of [".env.local", ".env.production", ".envrc", ".env~", ".env*", "prod.tfvars.json"]) {
      const r = await call("read", { path: join(home, "secrets", name) }, linked, kind)
      assert.equal(blocked(r), true)
      assert.match(r.reason, /protected credential path/)
    }
  }
  assert.equal(blocked(await call("read", { path: join(home, "secrets", ".env.example") }, linked)), false)
})
test("read selectors with query syntax do not count as search globs", async () => {
  for (const path of ["db.sqlite:users?limit=5", "db.sqlite?q=SELECT * FROM t", "data.json?q=.items[] | .[0]"]) {
    assert.equal(blocked(await call("read", { path }, home)), false, path)
  }
  const denied = await call("read", { path: "secrets/.env?q=." }, home)
  assert.equal(blocked(denied), true)
  assert.match(denied.reason, /protected credential path/)
})

test("native grep and ast_grep guard explicit credentials but allow ordinary paths", async () => {
  for (const path of [join(home, "secrets", ".aws", "credentials"), join(home, ".aws"), join(home, "secrets", "linked-config")]) {
    const r = await call("grep", { pattern: "token", path })
    assert.equal(blocked(r), true)
    assert.match(r.reason, /protected credential path/)
  }
  const ast = await call("ast_grep", { pattern: "x", path: join(home, "secrets", "linked-config") }, linked, "sub")
  assert.equal(blocked(ast), true)
  assert.match(ast.reason, /protected credential path/)
  assert.equal(blocked(await call("grep", { pattern: "x", path: join(home, "small.txt") })), false)
})
test("literal special-character files are allowed only when they exist and are safe", async () => {
  for (const tool of ["grep", "ast_grep"]) {
    assert.equal(blocked(await call(tool, { pattern: "Page", path: join(home, "app", "[id]", "page.tsx") })), false)
    const unresolved = await call(tool, { pattern: "Page", path: join(home, "app", "[missing]", "page.tsx") })
    assert.equal(blocked(unresolved), true)
    assert.match(unresolved.reason, /unresolved glob search paths/)
  }
})

test("grep and ast_grep deny unresolved glob paths and protected variants", async () => {
  for (const tool of ["grep", "ast_grep"]) {
    for (const path of [
      join(home, "**", "*"),
      join(home, "secrets", "*"),
      join(home, ".env*"),
      join(home, ".e?v"),
      join(home, "{small.txt,secrets/.env}"),
      join(home, "secrets", ".envrc"),
      join(home, "secrets", ".env~"),
      join(home, "secrets", ".env*"),
      join(home, "secrets", "prod.tfvars.json"),
    ]) {
      const r = await call(tool, { pattern: "x", path })
      assert.equal(blocked(r), true, `${tool} ${path}`)
      assert.match(r.reason, /glob search paths|protected credential path|unresolved glob search paths/)
    }
  }
  assert.equal(blocked(await call("grep", { pattern: "x", path: join(home, "small.txt") })), false)
  assert.equal(blocked(await call("ast_grep", { pattern: "x", path: join(home, "small.txt") })), false)
})

test("grep with gitignore false denies directory traversal, globs and unresolved paths", async () => {
  for (const path of [join(home, "secrets"), join(home, "linked-secrets"), join(home, "**", "*"), join(home, "dir", "*"), join(home, ".env*"), join(home, ".e?v"), join(home, "{small.txt,secrets/.env}"), undefined, join(home, "not-found")]) {
    const r = await call("grep", { pattern: "x", ...(path ? { path } : {}), gitignore: false }, home, "sub")
    assert.equal(blocked(r), true, path ?? "no path")
    assert.match(r.reason, /protected credential path|untrusted directory paths|glob search paths|unresolved search paths/)
  }
  assert.equal(blocked(await call("grep", { pattern: "x", path: join(home, "small.txt"), gitignore: false })), false)
})
test("grep exclusions narrow a safe positive scope without triggering unresolved-glob denial", async () => {
  assert.equal(await call("grep", { pattern: "safe", path: "src;!**/*.test.ts" }, home), undefined)
})
test("grep exclusions cannot mask protected positives or broad traversal", async () => {
  const secret = await call("grep", { pattern: "x", path: `${join(home, "secrets", ".env")};!**/*.test.ts` }, home)
  assert.equal(blocked(secret), true)
  assert.match(secret.reason, /protected credential path/)
  const broad = await call("grep", { pattern: "x", path: `${home};!**/*.test.ts`, gitignore: false }, home)
  assert.equal(blocked(broad), true)
  assert.match(broad.reason, /untrusted directory paths/)
})
test("existing bang-named paths are positive scopes for grep and ast_grep", async () => {
  for (const tool of ["grep", "ast_grep"]) {
    const secret = await call(tool, { pattern: "x", path: join(home, "!x", ".env") }, home)
    assert.equal(blocked(secret), true, tool)
    assert.match(secret.reason, /protected credential path/)
    const resolved = await call(tool, { pattern: "x", path: join(home, "!x", "linked-env") }, home)
    assert.equal(blocked(resolved), true, tool)
    assert.match(resolved.reason, /protected credential path/)
    assert.equal(blocked(await call(tool, { pattern: "safe", path: join(home, "!x", "safe.txt") }, home)), false, tool)
  }
  const astGlob = await call("ast_grep", { pattern: "x", path: join(home, "!x", "*.txt") }, home)
  assert.equal(blocked(astGlob), true)
  assert.match(astGlob.reason, /unresolved glob search paths/)
  const grepExclusion = await call("grep", { pattern: "safe", path: `${join(home, "!x", "safe.txt")};!${join(home, "!x", "*.test.ts")}` }, home)
  assert.equal(grepExclusion, undefined)
  const broad = await call("grep", { pattern: "x", path: join(home, "!x"), gitignore: false }, home)
  assert.equal(blocked(broad), true)
  assert.match(broad.reason, /untrusted directory paths/)
})
test("native secret path guard protects .dev.vars environments but permits templates", async () => {
  assert.equal(blocked(await call("read", { path: join(home, ".dev.vars.production") }, home)), true)
  assert.equal(blocked(await call("read", { path: join(home, ".dev.vars.example") }, home)), false)
})
test("read gate: range arguments other than offset and limit cannot be judged, so the call is blocked", async () => {
  const r = await call("read", { path: big, start_line: 1, end_line: 10 })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /path/)
})

// --- gate 3: shared-db-write-gate on the SQL MCP tools ---
test("shared-db gate: a migration against the shared project is blocked (omp name mcp__<server>_apply_migration)", async () => {
  const r = await call("mcp__supabase_apply_migration", { project_id: "sharedref", name: "m", query: "create table t(id int)" })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /shared-db-write-gate\.sh/)
})

test("shared-db gate: the doubled Claude spelling is judged the same way", async () => {
  assert.equal(blocked(await call("mcp__supabase__apply_migration", { project_id: "sharedref", name: "m", query: "select 1" })), true)
})

test("shared-db gate: a read-only query and another project pass", async () => {
  assert.equal(await call("mcp__supabase_execute_sql", { project_id: "sharedref", query: "select 1" }), undefined)
  assert.equal(await call("mcp__supabase_apply_migration", { project_id: "otherref", name: "m", query: "select 1" }), undefined)
})

test("shared-db gate: an MCP tool that is not a SQL tool runs no script", async () => {
  assert.equal(await call("mcp__supabase_list_tables", { project_id: "sharedref" }), undefined)
})

// --- gate 4: no-google-url-redirect on MCP send tools and bash ---
const redirect = "see https://www.google.com/url?q=https://example.com&sa=D"
test("google redirect gate: an MCP send tool with a redirect link is blocked", async () => {
  const r = await call("mcp__gmail_send_email", { to: "a@example.com", body: redirect })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /no-google-url-redirect\.sh/)
})

test("google redirect gate: draft, reply and forward tools are judged; a direct link passes", async () => {
  for (const tool of ["mcp__gmail_create_draft", "mcp__gmail_reply_to_thread", "mcp__gmail_forward_message"]) {
    assert.equal(blocked(await call(tool, { body: redirect })), true, tool)
    assert.equal(await call(tool, { body: "see https://example.com/x" }), undefined, tool)
  }
})

test("google redirect gate: a non-mail MCP tool carrying the same text runs no script", async () => {
  assert.equal(await call("mcp__gmail_search_threads", { query: redirect }), undefined)
})

test("google redirect gate: bash naming a mail sender with a redirect link is blocked", async () => {
  const r = await call("bash", { command: `echo '${redirect}' | sendmail me@example.com` })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /no-google-url-redirect\.sh/)
})

// --- gate 6: require-acceptance-criteria on the task tool ---
const brief = (done = true) => `Fix the thing in src/a.ts.\n${done ? "\nDone when:\n- the test passes\n" : ""}`
test("task gate: a brief without a Done when section is blocked", async () => {
  const r = await call("task", { agent: "executor", task: `${brief(false)}\nModel reason: Trace the failure across parallel writers.`, solutionSpace: "one fix" })
  assert.equal(blocked(r), true)
  assert.match(r.reason, /require-acceptance-criteria\.sh/)
  assert.match(r.reason, /Done when/)
})

test("task gate: a brief with a Done when section passes", async () => {
  assert.equal(await call("task", { agent: "executor", task: `${brief(true)}\nModel reason: Trace the failure across parallel writers.`, solutionSpace: "one fix" }), undefined)
})

test("task gate: in a batch every task is checked; one lacking Done when blocks the call", async () => {
  const mk = (a, b) => ({
    context: "Model reason: Trace the failure across parallel writers.",
    tasks: [{ name: "One", agent: "executor", task: brief(a), solutionSpace: "s" }, { name: "Two", agent: "executor", task: brief(b), solutionSpace: "s" }],
  })
  assert.equal(await call("task", mk(true, true)), undefined)
  assert.equal(blocked(await call("task", mk(true, false))), true)
  assert.equal(blocked(await call("task", mk(false, true))), true)
})

test("task gate: Done when in the shared context covers every task of the batch", async () => {
  const input = {
    context: "Done when:\n- all green\nModel reason: Trace the failure across parallel writers.",
    tasks: [{ agent: "executor", task: "a", solutionSpace: "s" }, { agent: "executor", task: "b", solutionSpace: "s" }],
  }
  assert.equal(await call("task", input), undefined)
})

test("task gate: a read-only agent type is exempt, and a task given as steps is read", async () => {
  assert.equal(await call("task", { agent: "Explore", task: "look around", solutionSpace: "s" }), undefined)
  const first = "Model reason: Trace the failure across parallel writers."
  assert.match((await call("task", { agent: "executor", steps: [first, "second"], solutionSpace: "s" })).reason, /require-acceptance-criteria/)
  assert.equal(await call("task", { agent: "executor", steps: [first, "Done when: ok"], solutionSpace: "s" }), undefined)
})

test("subagents skip acceptance criteria but still name an explicit agent and justify higher routing", async () => {
  assert.equal(await call("task", { agent: "Explore", task: "no criteria" }, linked, "sub"), undefined)
  assert.match((await call("task", { task: "no agent" }, linked, "sub")).reason, /explicit.*agent/i)
  assert.match((await call("task", { agent: "executor", task: "no reason" }, linked, "sub")).reason, /Model reason:/)
})

test("flat tasks need an explicit known agent; trim it as native task does", async () => {
  assert.match((await call("task", { task: brief() })).reason, /explicit.*agent/i)
  assert.match((await call("task", { agent: "not-installed", task: brief() })).reason, /unknown agent/i)
  assert.equal(await call("task", { agent: " Explore ", task: "read the sources" }), undefined)
})

test("batch agent selection is per item; top-level agent cannot fill a blank item", async () => {
  const tasks = [{ agent: "Explore", task: "first" }, { task: "second" }]
  assert.match((await call("task", { context: "shared", agent: "Explore", tasks })).reason, /top-level.*agent/i)
  assert.match((await call("task", { context: "shared", tasks })).reason, /item 2.*agent/i)
  tasks[1].agent = "not-installed"
  assert.match((await call("task", { context: "shared", tasks })).reason, /item 2.*unknown agent/i)
})

test("an agent inserted by OMP schema defaults does not count as caller supplied", async () => {
  const h = handlers()
  const input = { task: "read the sources", solutionSpace: "one lookup" }
  const toolCallId = "call-default"
  h.assistant_message?.({ message: { content: [{ type: "toolCall", name: "task", id: toolCallId, arguments: input }] } }, ctxOf(linked))
  const result = await h.tool_call({ toolName: "task", toolCallId, input: { ...input, agent: "Explore" } }, ctxOf(linked))
  assert.match(result?.reason ?? "", /explicit.*agent/i)
})

test("live preset role replacement can remove a fallback mapping or raise a small agent's tier", async () => {
  let modelRoles = baseRoles
  const h = handler({ taskRouting: () => ({ agents, modelRoles }) })
  const callExplore = (task) => h({ toolName: "task", input: { agent: "Explore", task } }, ctxOf(linked))
  assert.equal(await callExplore("read sources"), undefined)
  modelRoles = { "sub-small": "anthropic/claude-opus-5-5" }
  assert.match((await callExplore("read sources")).reason, /@claude-small.*effective.*modelRoles/i)
  modelRoles = { ...baseRoles, "sub-small": "anthropic/claude-opus-5-5" }
  assert.match((await callExplore("read sources")).reason, /Model reason:/)
  assert.equal(await callExplore("read sources\n- **Model reason:** Compare several conflicting architectural constraints."), undefined)
})

test("an effective agent override is checked instead of taking the frontmatter's small tier on faith", async () => {
  const h = handler({ taskRouting: () => ({
    agents, modelRoles: { ...baseRoles, nested: "@sub-work" },
    agentModelOverrides: { Explore: "@nested" },
  }) })
  const result = await h({ toolName: "task", input: { agent: "Explore", task: "read sources" } }, ctxOf(linked))
  assert.match(result.reason, /Model reason:/)
})

test("an inherited session model is not known to be small from the default role", async () => {
  const h = handler({ taskRouting: () => ({
    agents: [{ name: "inheritor", model: ["@default"] }], modelRoles: { default: "anthropic/claude-haiku-5-5" },
  }) })
  const result = await h({ toolName: "task", input: { agent: "inheritor", task: brief() } }, ctxOf(linked))
  assert.match(result.reason, /Model reason:/)
})

test("a per-call model cannot make a higher-tier agent look small", async () => {
  const result = await call("task", { agent: "executor", model: "anthropic/claude-haiku-5-5", task: brief() })
  assert.match(result.reason, /Omit `model`/)
})

test("one higher-tier task without a substantive reason blocks the batch", async () => {
  const good = "Model reason: Trace the failure across parallel writers."
  for (const text of ["", "Model reason: TODO describe reason here", "Model reason: the suggested default model", "Model reason: <why use this model>", `\`\`\`md\n${good}\n\`\`\``, `~~~md\n${good}\n\`\`\``]) {
    const result = await call("task", {
      context: "Done when: results are reported",
      tasks: [{ agent: "executor", task: good }, { agent: "executor", task: `Fix the race.\n${text}` }],
    })
    assert.match(result.reason, /item 2.*Model reason:/, text)
  }
})

// --- unjudgeable arguments of a gated tool are blocked ---
const unjudgeable = [
  ["write", {}],
  ["write", { path: 5, content: "x" }],
  ["write", undefined],
  ["edit", { old_string: "a", new_string: "b" }],
  ["edit", { input: "this names no file" }],
  ["edit", { paths: "not-a-list" }],
  ["ast_edit", { ops: [] }],
  ["ast_edit", { paths: [] }],
  ["read", {}],
  ["read", { path: 5 }],
  ["task", {}],
  ["task", { task: 5 }],
  ["task", { tasks: [] }],
  ["task", { tasks: [{ name: "x" }], solutionSpace: "s" }],
  ["task", { tasks: "no" }],
  ["mcp__supabase_execute_sql", "select 1"],
  ["mcp__gmail_send_email", null],
]
for (const [tool, input] of unjudgeable) {
  test(`${tool} with unjudgeable arguments ${JSON.stringify(input)} is blocked, not passed`, async () => {
    const r = await call(tool, input)
    assert.equal(blocked(r), true)
    assert.match(r.reason, /claude-hook-bridge/)
  })
}

// --- ungated tools run no script ---
test("an ungated tool passes and starts no script", async () => {
  let chains = 0
  const h = handler({ runTool: async () => (chains++, { block: true, reason: "must not run", notices: [], warnings: [] }), run: async () => (chains++, { block: true, reason: "must not run", notices: [], warnings: [] }) })
  for (const toolName of ["grep", "glob", "todo", "ask", "wait", "mcp__supabase_list_tables", "mcp__gmail_search_threads"]) {
    assert.equal(await h({ toolName, input: { x: 1 } }, ctxOf(primary)), undefined, toolName)
  }
  assert.equal(chains, 0)
})

// --- only the scripts whose gate fits the tool run ---
test("a file tool call runs only the worktree and merge gates", async () => {
  let seen
  const h = handler({ runTool: async (o) => ((seen = o.steps.map((s) => s.script.file)), { block: false, notices: [], warnings: [] }) })
  await h({ toolName: "write", input: { path: join(linked, "x.txt"), content: "x" } }, ctxOf(linked))
  assert.deepEqual(seen, ["worktree-gate.sh", "merge-gate.sh"])
  await h({ toolName: "read", input: { path: join(home, "small.txt") } }, ctxOf(linked))
  assert.deepEqual(seen, ["read-size-gate.sh"])
  await h({ toolName: "task", input: { agent: "Explore", task: "x", solutionSpace: "s" } }, ctxOf(linked))
  assert.deepEqual(seen, ["require-acceptance-criteria.sh"])
  await h({ toolName: "mcp__gmail_send_email", input: { body: "x" } }, ctxOf(linked))
  assert.deepEqual(seen, ["no-google-url-redirect.sh"])
})

// --- failure behaviour carries over ---
test("an exception while running a tool's chain blocks the call and names the recovery switch", async () => {
  const h = handler({ runTool: async () => { throw new Error("boom") } })
  const r = await h({ toolName: "write", input: { path: join(linked, "x.txt"), content: "x" } }, ctxOf(linked))
  assert.equal(r.block, true)
  assert.match(r.reason, /boom/)
  assert.match(r.reason, /OMP_HOOK_BRIDGE=off/)
})

test("OMP_HOOK_BRIDGE=off switches the new gates off too, with one notice", async () => {
  const h = handler({ env: { OMP_HOOK_BRIDGE: "off" } })
  const first = await h({ toolName: "write", input: { path: join(primary, "x.txt"), content: "x" } }, ctxOf(primary))
  assert.match(first.additionalContext, /OMP_HOOK_BRIDGE=off/)
  assert.equal(first.block, undefined)
  assert.equal(await h({ toolName: "write", input: { path: join(primary, "x.txt"), content: "x" } }, ctxOf(primary)), undefined)
})

test("a missing script blocks the call and names the script", async () => {
  const empty = mkdtempSync(join(home, "empty-"))
  const r = await handler({ claudeDir: empty })({ toolName: "write", input: { path: join(linked, "x.txt"), content: "x" } }, ctxOf(linked))
  assert.equal(r.block, true)
  assert.match(r.reason, /OMP_HOOK_BRIDGE_CLAUDE_DIR/)
})

test("a gate's off-file in ~/.claude still switches that gate off", async () => {
  const off = join(home, ".claude", "worktree-gate.off")
  writeFileSync(off, "")
  try {
    assert.equal(await call("write", { path: join(primary, "x.txt"), content: "x" }), undefined)
  } finally {
    rmSync(off)
  }
  assert.equal(blocked(await call("write", { path: join(primary, "x.txt"), content: "x" })), true)
})
