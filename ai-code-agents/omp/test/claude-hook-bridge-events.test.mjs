// The bridge on omp's lifecycle events (end of turn, prompt, session start, subagent start and
// hand-back, brain tool failures), through the handlers makeExtension registers on a fake `pi`, with
// the real Claude hook scripts under a temp HOME, a temp cache dir and temp git repos. The scripts keep
// state per session id under the cache dir, so every test uses its own session id and nothing here
// touches the real ~/.claude or ~/.cache.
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

const home = realpathSync(mkdtempSync(join(tmpdir(), "bridge-events-")))
mkdirSync(join(home, ".claude"))
const cache = join(home, "cache")
mkdirSync(cache)
const card = join(home, "brain-card.md")
writeFileSync(card, "| wrong | right |\n|---|---|\n| foo_col | use bar_col instead |\n")
const env = { ...process.env, HOME: home, XDG_CACHE_HOME: cache, BRAIN_SCHEMA_CARD: card, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", PUBLIC_TEXT_GATE_NO_NETWORK: "1" }
for (const k of Object.keys(env)) if (/^(CLAUDE_|OMP_|CLOCK_REMINDER)/.test(k)) delete env[k]
test.after(() => rmSync(home, { recursive: true, force: true }))

const git = (cwd, ...a) => execFileSync("git", a, { cwd, env })
function mkrepo(name) {
  const d = join(home, name)
  mkdirSync(d)
  git(d, "init", "-q", "-b", "main")
  git(d, "config", "user.name", "t")
  git(d, "config", "user.email", "t@example.invalid")
  mkdirSync(join(d, ".claude"))
  writeFileSync(join(d, ".claude", "git-checks"), "true\n")
  mkdirSync(join(d, "docs/context"), { recursive: true })
  writeFileSync(join(d, "docs/context/INDEX.md"), "# Context docs\n\n- [a.md](a.md) : read when testing the bridge\n")
  writeFileSync(join(d, "a.txt"), "a\n")
  git(d, "add", "-A")
  git(d, "commit", "-q", "-m", "init")
  git(home, "init", "-q", "--bare", "-b", "main", join(home, `${name}.git`))
  git(d, "remote", "add", "origin", join(home, `${name}.git`))
  git(d, "push", "-q", "origin", "main")
  git(d, "fetch", "-q", "origin")
  git(d, "remote", "set-head", "origin", "main")
  return d
}
const repo = mkrepo("repo")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let n = 0
const newSid = () => `sess-${++n}`
function setup(deps = {}, { sid = newSid(), cwd = repo, agent = { kind: "main", id: "m", name: "main" } } = {}) {
  const handlers = {}
  const notes = []
  const calls = []
  const sent = []
  const runEvent = deps.runEvent ?? ((o) => runChain(o))
  makeExtension({ env: {}, scriptEnv: env, ...deps, runEvent: (o) => (calls.push(o), runEvent(o)) })({ on: (e, fn) => (handlers[e] = fn), sendMessage: (m, o) => sent.push({ m, o }) })
  const ctx = { cwd, hasUI: true, ui: { notify: (m, l) => notes.push({ m, l }) }, agent, sessionManager: { getSessionId: () => sid } }
  const prompt = (text) => handlers.before_agent_start({ type: "before_agent_start", reason: "prompt", prompt: text, systemPrompt: [] }, ctx)
  const assistant = (text, stopReason = "stop") => ({ role: "assistant", stopReason, content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text }] })
  // omp's own session id for session_stop can differ from the session manager's (a provider session id).
  const stop = (text, { active = false, stopReason = "stop" } = {}) =>
    handlers.session_stop({ type: "session_stop", messages: [], turn_id: 0, last_assistant_message: assistant(text, stopReason), session_id: `provider-${sid}`, stop_hook_active: active, signal: new AbortController().signal }, ctx)
  // omp's turn_end for a session: the assistant message of the turn and the results of its tool calls.
  const turnEnd = (message, toolResults = []) => handlers.turn_end({ type: "turn_end", message, toolResults }, ctx)
  return { handlers, notes, calls, ctx, sid, prompt, stop, sent, turnEnd, assistant }
}
const long = "x".repeat(1200)
const messageText = (r) => String(r?.message?.content ?? "")

// A claude config folder holding only the given local-hooks scripts.
function fakeClaude(files) {
  const root = mkdtempSync(join(home, "fake-claude-"))
  mkdirSync(join(root, "local-hooks"))
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(root, "local-hooks", name), body)
    chmodSync(join(root, "local-hooks", name), 0o755)
  }
  return root
}

// --- 1. completion gate on session_stop ---
test("session_stop: code changed this turn and no status line continues the session with a reason", async () => {
  const t = setup()
  await t.prompt("do it")
  await sleep(250)
  writeFileSync(join(repo, "a.txt"), `a\n${t.sid}\n`)
  const r = await t.stop("All done. The change is complete and working.")
  assert.equal(r?.continue, true)
  assert.match(r.additionalContext, /completion-gate\.sh/)
  assert.match(r.additionalContext, /Verified:/)
  // A hard block would skip omp's own continuation cap, so the bridge asks for a continuation instead.
  assert.equal(r.decision, undefined)
  git(repo, "checkout", "-q", "--", "a.txt")
})

test("session_stop: a Not verified line with a reason lets the turn end", async () => {
  const t = setup()
  await t.prompt("do it")
  await sleep(250)
  writeFileSync(join(repo, "a.txt"), `a\n${t.sid}\n`)
  const r = await t.stop("Done, but untested.\n\nNot verified: no test run in this repo")
  assert.equal(r, undefined)
  git(repo, "checkout", "-q", "--", "a.txt")
})

// --- 2. reply cap: blocked once, then allowed ---
test("session_stop: an over-cap reply is blocked once, then allowed when omp reports stop_hook_active", async () => {
  const t = setup()
  await t.prompt("hello")
  const first = await t.stop(long)
  assert.equal(first?.continue, true)
  assert.match(first.additionalContext, /enforce-response-cap\.sh/)
  assert.match(first.additionalContext, /1200 characters/)
  const second = await t.stop(long, { active: true })
  assert.equal(second, undefined)
  // The payload said so truthfully, and omitted the transcript path (omp's format is not Claude's).
  const payloads = t.calls.filter((c) => c.steps.some((s) => s.script.file === "enforce-response-cap.sh")).map((c) => c.steps[0].payloads[0])
  assert.deepEqual(payloads.map((p) => p.stop_hook_active), [false, true])
  assert.equal(payloads[0].transcript_path, undefined)
  assert.equal(payloads[0].last_assistant_message, long, "plain text of the text parts only, no thinking")
  assert.equal(payloads[0].agent_id, undefined, "main session: no agent_id")
})

test("approval phrases: go long then a long reply is allowed; the next prompt ends the one-shot approval", async () => {
  const t = setup()
  await t.prompt("go long")
  assert.equal(await t.stop(long), undefined, "stop sees the approval the prompt wrote, under the same session id")
  await t.prompt("thanks")
  const r = await t.stop(long)
  assert.equal(r?.continue, true)
  assert.match(r.additionalContext, /enforce-response-cap\.sh/)
})

test("approval phrases: limit off lasts for the session until limit on", async () => {
  const t = setup()
  await t.prompt("limit off")
  await t.prompt("next question")
  assert.equal(await t.stop(long), undefined)
  await t.prompt("limit on")
  assert.equal((await t.stop(long))?.continue, true)
})

// --- 3. several blockers at once ---
test("session_stop: two scripts blocking together are joined into one continuation", async () => {
  const t = setup()
  await t.prompt("do it")
  await sleep(250)
  writeFileSync(join(repo, "a.txt"), `a\n${t.sid}\n`)
  const r = await t.stop(long)
  git(repo, "checkout", "-q", "--", "a.txt")
  assert.equal(r?.continue, true)
  assert.match(r.additionalContext, /enforce-response-cap\.sh/)
  assert.match(r.additionalContext, /completion-gate\.sh/)
  assert.ok(r.additionalContext.indexOf("enforce-response-cap.sh") < r.additionalContext.indexOf("completion-gate.sh"), "settings order")
})

// --- 4. advisory failures never trap the session ---
test("session_stop: missing and crashing scripts let the turn end, with warnings", async () => {
  const claudeDir = fakeClaude({ "completion-gate.sh": "#!/usr/bin/env bash\necho boom >&2\nexit 1\n" })
  const t = setup({ claudeDir })
  const r = await t.stop("hello")
  assert.equal(r, undefined)
  const warnings = t.notes.filter((x) => x.l === "warning").map((x) => x.m).join("\n")
  assert.match(warnings, /enforce-response-cap\.sh.*not found/)
  assert.match(warnings, /completion-gate\.sh.*exited 1.*boom/)
})

test("session_stop: no scripts at all, garbage output and a timeout all end the turn", async () => {
  const empty = setup({ claudeDir: fakeClaude({}) })
  assert.equal(await empty.stop("hello"), undefined)
  assert.ok(empty.notes.some((x) => x.l === "warning"))
  const garbage = setup({ claudeDir: fakeClaude({ "enforce-response-cap.sh": "#!/usr/bin/env bash\necho 'not json {'\n" }) })
  assert.equal(await garbage.stop("hello"), undefined)
  assert.ok(garbage.notes.some((x) => x.l === "warning" && /not valid JSON/.test(x.m)))
  const slow = setup({ claudeDir: fakeClaude({ "enforce-response-cap.sh": "#!/usr/bin/env bash\nsleep 30\n" }), runEvent: (o) => runChain({ ...o, timeoutMs: 300 }) })
  const started = Date.now()
  assert.equal(await slow.stop("hello"), undefined)
  assert.ok(Date.now() - started < 5000)
  assert.ok(slow.notes.some((x) => x.l === "warning" && /timed out/.test(x.m)))
})

test("session_stop: an error inside the bridge ends the turn with a warning, it does not throw", async () => {
  const t = setup({ runEvent: async () => { throw new Error("boom") } })
  assert.equal(await t.stop("hello"), undefined)
  assert.ok(t.notes.some((x) => x.l === "warning" && /boom/.test(x.m)))
})

test("a script that exits 2 on Stop is a block (stderr is the reason); a script's own notice is shown", async () => {
  const t = setup({ claudeDir: fakeClaude({ "enforce-response-cap.sh": "#!/usr/bin/env bash\necho 'too long' >&2\nexit 2\n", "completion-gate.sh": "#!/usr/bin/env bash\necho '{\"systemMessage\":\"heads up\"}'\n" }) })
  const r = await t.stop("hello")
  assert.equal(r?.continue, true)
  assert.match(r.additionalContext, /too long/)
  assert.ok(t.notes.some((x) => x.l === "info" && /heads up/.test(x.m)))
})

// --- 5. no endless loops ---
test("a Stop script that keeps blocking continues the session once, never again", async () => {
  const claudeDir = fakeClaude({ "completion-gate.sh": '#!/usr/bin/env bash\ncat >/dev/null\necho \'{"decision":"block","reason":"again and again"}\'\n' })
  const t = setup({ claudeDir })
  let continuations = 0
  let active = false
  // omp's loop: it continues while a handler asks, and reports stop_hook_active from the second stop on.
  for (let i = 0; i < 8; i++) {
    const r = await t.stop("reply", { active })
    if (!r?.continue) break
    continuations++
    active = true
  }
  assert.equal(continuations, 1)
  assert.ok(t.notes.some((x) => x.l === "warning" && /stop_hook_active/.test(x.m)), "the ignored block is reported")
})

test("session_stop is skipped for an aborted or errored turn, a missing reply and subagents", async () => {
  const t = setup()
  assert.equal(await t.stop(long, { stopReason: "error" }), undefined)
  assert.equal(await t.stop(long, { stopReason: "aborted" }), undefined)
  assert.equal(await t.handlers.session_stop({ type: "session_stop", messages: [], turn_id: 0, session_id: "x", stop_hook_active: false }, t.ctx), undefined)
  assert.equal(t.calls.length, 0)
  const sub = setup({}, { agent: { kind: "sub", id: "a1", name: "executor" } })
  assert.equal(await sub.stop(long), undefined, "the reply cap is a person-facing rule: main session only")
  assert.equal(sub.calls.length, 0)
})

// --- 6. prompt reminders and context ---
test("before_agent_start: reminders are joined into one hidden agent-attributed message", async () => {
  writeFileSync(join(home, ".claude", "clock-reminders.conf"), "daily|1-7|00:00-24:00|*|Post your standup in the portal.\n")
  const t = setup()
  const r = await t.prompt("hello")
  rmSync(join(home, ".claude", "clock-reminders.conf"))
  assert.ok(r?.message && !Array.isArray(r.message), "exactly one message")
  assert.equal(r.message.display, false)
  assert.equal(r.message.attribution, "agent")
  assert.match(r.message.customType, /claude-hook/)
  const text = messageText(r)
  assert.doesNotMatch(text, /Delegation mode/, "delegate-reminder is not bridged")
  assert.match(text, /Reply length cap/)
  assert.match(text, /Post your standup in the portal/)
  assert.ok(t.notes.some((x) => x.l === "info" && /Post your standup/.test(x.m)), "the clock systemMessage is shown to the person")
  // Prompt scripts only; none of the Stop or subagent scripts ran on a prompt.
  const ran = t.calls.flatMap((c) => c.steps.map((s) => s.script.file))
  assert.ok(!ran.includes("enforce-response-cap.sh") && !ran.includes("handback-gate.sh"))
})

test("before_agent_start: context docs are injected once per session and again after session_clear", async () => {
  const t = setup()
  const first = messageText(await t.prompt("one"))
  assert.match(first, /This repo keeps context docs/)
  assert.match(first, /read when testing the bridge/)
  const second = messageText(await t.prompt("two"))
  assert.doesNotMatch(second, /This repo keeps context docs/)
  assert.match(second, /Reply length cap/, "prompt reminders still come on every prompt")
  await t.handlers.session_clear({ type: "session_clear" }, t.ctx)
  assert.match(messageText(await t.prompt("three")), /This repo keeps context docs/)
  const other = setup({}, { sid: newSid() })
  assert.match(messageText(await other.prompt("one")), /This repo keeps context docs/, "a new session is a new start")
})

test("before_agent_start: a revive passes without running anything", async () => {
  const t = setup()
  const r = await t.handlers.before_agent_start({ type: "before_agent_start", reason: "revive", prompt: "", systemPrompt: [] }, t.ctx)
  assert.equal(r, undefined)
  assert.equal(t.calls.length, 0)
})

test("before_agent_start: a failing prompt script gives a warning and the prompt goes through", async () => {
  const t = setup({ claudeDir: fakeClaude({ "reply-cap-prompt.sh": "#!/usr/bin/env bash\nexit 7\n" }) })
  const r = await t.prompt("hello")
  assert.equal(r, undefined)
  assert.ok(t.notes.some((x) => x.l === "warning" && /reply-cap-prompt\.sh.*exited 7/.test(x.m)))
  const crash = setup({ runEvent: async () => { throw new Error("kaput") } })
  assert.equal(await crash.prompt("hello"), undefined)
  assert.ok(crash.notes.some((x) => x.l === "warning" && /kaput/.test(x.m)))
})

// --- 7. subagents ---
test("a subagent's first prompt gets the SubagentStart context once, and no prompt reminders", async () => {
  const sub = setup({}, { agent: { kind: "sub", id: "a-start", name: "executor" } })
  const first = messageText(await sub.prompt("do the task"))
  assert.match(first, /This repo keeps context docs/)
  assert.match(first, /Acceptance check/)
  assert.match(first, /Hand-back length/)
  assert.doesNotMatch(first, /Reply length cap|Delegation mode/)
  assert.equal(await sub.prompt("again"), undefined)
  const payload = sub.calls[0].steps[0].payloads[0]
  assert.equal(payload.hook_event_name, "SubagentStart")
  assert.equal(payload.agent_id, "a-start")
  assert.equal(payload.agent_type, "executor")
})

test("hand-back check on a subagent's yield: a bare met is sent back, one with evidence passes", async () => {
  const agent = { kind: "sub", id: "a-hand-1", name: "executor" }
  const t = setup({}, { agent })
  const yieldCall = (data) => t.handlers.tool_call({ toolName: "yield", input: { data } }, t.ctx)
  const bare = await yieldCall({ summary: "Done.\n\nAcceptance check\n- tests pass : met\n\nContext docs: none in this repo" })
  assert.equal(bare?.block, true)
  assert.match(bare.reason, /handback-gate\.sh/)
  assert.match(bare.reason, /no evidence/)
  assert.equal(await yieldCall("Done.\n\nAcceptance check\n- tests pass : met : node --test foo, 14 passed\n\nContext docs: none in this repo"), undefined)
  const none = await t.handlers.tool_call({ toolName: "yield", input: { data: "just words" } }, { ...t.ctx, agent: { ...agent, id: "a-hand-2" } })
  assert.equal(none?.block, true)
  assert.match(none.reason, /no 'Acceptance check' section/)
})

test("hand-back check: only a terminal string-bearing yield of a subagent is judged", async () => {
  const sub = setup({}, { agent: { kind: "sub", id: "a-hand-3", name: "executor" } })
  const call = (input, t = sub) => t.handlers.tool_call({ toolName: "yield", input }, t.ctx)
  assert.equal(await call({ error: "could not" }), undefined)
  assert.equal(await call({ type: ["findings"], data: { a: "b" } }), undefined)
  assert.equal(await call({ data: { count: 3 } }), undefined)
  assert.equal(sub.calls.length, 0)
  const main = setup()
  assert.equal(await call({ data: "no section" }, main), undefined)
  assert.equal(main.calls.length, 0)
})

test("hand-back check: a crashing script allows the yield with a warning; a repeat is allowed after two send-backs", async () => {
  const crash = setup({ claudeDir: fakeClaude({ "handback-gate.sh": "#!/usr/bin/env bash\nexit 1\n" }) }, { agent: { kind: "sub", id: "a-hand-4", name: "executor" } })
  assert.equal(await crash.handlers.tool_call({ toolName: "yield", input: { data: "x" } }, crash.ctx), undefined)
  assert.ok(crash.notes.some((x) => x.l === "warning" && /handback-gate\.sh/.test(x.m)))
  const t = setup({}, { agent: { kind: "sub", id: "a-hand-5", name: "executor" } })
  const results = []
  for (let i = 0; i < 3; i++) results.push((await t.handlers.tool_call({ toolName: "yield", input: { data: "no section" } }, t.ctx))?.block === true)
  assert.deepEqual(results, [true, true, false], "the script's own cap of two send-backs ends it")
})

// --- 8. brain schema hint on a failed Brain tool ---
test("tool_result: a Brain column error gets the schema hint once per tool call", async () => {
  const t = setup()
  const event = (over = {}) => ({ type: "tool_result", toolName: "mcp__brain_execute_sql", toolCallId: `call-${t.sid}`, input: { query: "select foo_col from tasks" }, content: [{ type: "text", text: 'ERROR: column "foo_col" does not exist' }], isError: true, ...over })
  const r = await t.handlers.tool_result(event(), t.ctx)
  assert.match(r.additionalContext, /Likely correction: foo_col -> use bar_col instead/)
  assert.equal(await t.handlers.tool_result(event(), t.ctx), undefined, "same call id: one hint")
  const ran = t.calls.length
  assert.equal(await t.handlers.tool_result(event({ isError: false, toolCallId: "other" }), t.ctx), undefined)
  assert.equal(await t.handlers.tool_result(event({ toolName: "mcp__github_search", toolCallId: "other2" }), t.ctx), undefined)
  assert.equal(await t.handlers.tool_result(event({ toolName: "bash", toolCallId: "other3" }), t.ctx), undefined)
  assert.equal(t.calls.length, ran, "success, other servers and other tools run no script")
  const payload = t.calls[0].steps[0].payloads[0]
  assert.equal(payload.hook_event_name, "PostToolUseFailure")
  assert.equal(payload.tool_name, "mcp__brain__execute_sql", "Claude's spelling, which the script matches")
})

test("tool_result: a crashing hint script leaves the tool result alone with a warning", async () => {
  const t = setup({ claudeDir: fakeClaude({ "brain-schema-hint.sh": "#!/usr/bin/env bash\nexit 3\n" }) })
  const r = await t.handlers.tool_result({ type: "tool_result", toolName: "mcp__brain__execute_sql", toolCallId: "c9", input: {}, content: [{ type: "text", text: "boom" }], isError: true }, t.ctx)
  assert.equal(r, undefined)
  assert.ok(t.notes.some((x) => x.l === "warning" && /brain-schema-hint\.sh/.test(x.m)))
})

// --- 9. off switch ---
test("OMP_HOOK_BRIDGE=off turns the lifecycle hooks off too", async () => {
  const t = setup({ env: { OMP_HOOK_BRIDGE: "off" } }, { agent: { kind: "sub", id: "a-off", name: "executor" } })
  assert.equal(await t.prompt("hello"), undefined)
  assert.equal(await t.stop(long), undefined)
  assert.equal(await t.handlers.tool_result({ type: "tool_result", toolName: "mcp__brain__execute_sql", toolCallId: "off1", input: {}, content: [{ type: "text", text: 'column "foo_col" does not exist' }], isError: true }, t.ctx), undefined)
  assert.equal(await t.handlers.tool_call({ toolName: "yield", input: { data: "no section" } }, t.ctx)?.block, undefined)
  assert.equal(t.calls.length, 0)
})

test("an off-file in ~/.claude still switches a script off for omp", async () => {
  writeFileSync(join(home, ".claude", "completion-gate.off"), "")
  try {
    const t = setup()
    await t.prompt("do it")
    await sleep(250)
    writeFileSync(join(repo, "a.txt"), `a\n${t.sid}\n`)
    assert.equal(await t.stop("All done."), undefined)
    git(repo, "checkout", "-q", "--", "a.txt")
  } finally {
    rmSync(join(home, ".claude", "completion-gate.off"))
  }
})

// --- 9. hand-back check when the subagent ends with a plain final message (omp's default: no yield) ---
const goodReport = "Done.\n\nAcceptance check\n- tests pass : met : node --test foo, 14 passed\n\nContext docs: none in this repo"
const bareReport = "Done.\n\nAcceptance check\n- tests pass : met\n\nContext docs: none in this repo"

test("subagent turn_end with a final message: a bare met is sent back as a hidden follow-up turn, a good report is not", async () => {
  const t = setup({}, { agent: { kind: "sub", id: "a-te-1", name: "executor" } })
  await t.turnEnd(t.assistant(bareReport))
  assert.equal(t.sent.length, 1)
  assert.match(t.sent[0].m.content, /handback-gate\.sh/)
  assert.match(t.sent[0].m.content, /no evidence/)
  assert.equal(t.sent[0].m.display, false)
  assert.equal(t.sent[0].m.attribution, "agent")
  assert.equal(t.sent[0].o.triggerTurn, true)
  assert.equal(t.sent[0].o.deliverAs, "followUp")
  const payload = t.calls[0].steps[0].payloads[0]
  assert.equal(payload.tool_input.message, bareReport)
  assert.equal(payload.agent_id, `${t.sid}-a-te-1`)
  await t.turnEnd(t.assistant(goodReport))
  assert.equal(t.sent.length, 1, "the corrected report is accepted at once")
  const ok = setup({}, { agent: { kind: "sub", id: "a-te-2", name: "executor" } })
  await ok.turnEnd(ok.assistant(goodReport))
  assert.equal(ok.sent.length, 0, "a good report is accepted at the first try")
})

test("subagent turn_end: never loops, and skips the main session, tool turns, errors and empty text", async () => {
  const t = setup({}, { agent: { kind: "sub", id: "a-te-3", name: "executor" } })
  for (let i = 0; i < 5; i++) await t.turnEnd(t.assistant("no section at all"))
  assert.equal(t.sent.length, 2, "the script's cap of two send-backs, and the bridge's own cap, end it")
  const quiet = setup({}, { agent: { kind: "sub", id: "a-te-4", name: "executor" } })
  await quiet.turnEnd({ role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "no section" }, { type: "toolCall", name: "bash", id: "x", arguments: {} }] }, [{}])
  await quiet.turnEnd(quiet.assistant("no section", "error"))
  await quiet.turnEnd(quiet.assistant("no section", "aborted"))
  await quiet.turnEnd(quiet.assistant("   "))
  await quiet.turnEnd({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "x" }] })
  await quiet.turnEnd({ role: "user", content: "x" })
  await quiet.turnEnd(undefined)
  assert.equal(quiet.sent.length, 0)
  assert.equal(quiet.calls.length, 0)
  const main = setup()
  await main.turnEnd(main.assistant("no section"))
  assert.equal(main.sent.length, 0)
  assert.equal(main.calls.length, 0)
})

test("subagent turn_end: a crashing or missing script fails open with a warning; the bridge off does nothing", async () => {
  const crash = setup({ claudeDir: fakeClaude({ "handback-gate.sh": "#!/usr/bin/env bash\nexit 1\n" }) }, { agent: { kind: "sub", id: "a-te-5", name: "executor" } })
  await crash.turnEnd(crash.assistant("no section"))
  assert.equal(crash.sent.length, 0)
  const off = setup({ env: { OMP_HOOK_BRIDGE: "off" } }, { agent: { kind: "sub", id: "a-te-6", name: "executor" } })
  await off.turnEnd(off.assistant("no section"))
  assert.equal(off.sent.length, 0)
  const boom = setup({ runEvent: () => { throw new Error("kaput") } }, { agent: { kind: "sub", id: "a-te-7", name: "executor" } })
  await boom.turnEnd(boom.assistant("no section"))
  assert.equal(boom.sent.length, 0)
  assert.ok(boom.notes.some((x) => x.l === "warning" && /kaput/.test(x.m)))
})

// --- 10. yield with data as a JSON-encoded string (what omp 19.6.0 + Anthropic sends) ---
test("hand-back check: a JSON-string data is read as the object it encodes", async () => {
  const t = setup({}, { agent: { kind: "sub", id: "a-hand-6", name: "executor" } })
  const call = (report) => t.handlers.tool_call({ toolName: "yield", input: { data: JSON.stringify({ report }) } }, t.ctx)
  const bare = await call(bareReport)
  assert.equal(bare?.block, true)
  assert.match(bare.reason, /no evidence/, "the script saw real lines, not one escaped line")
  assert.equal(await call(goodReport), undefined)
  const arr = setup({}, { agent: { kind: "sub", id: "a-hand-7", name: "executor" } })
  assert.equal(await arr.handlers.tool_call({ toolName: "yield", input: { data: JSON.stringify([goodReport]) } }, arr.ctx), undefined)
  const raw = setup({}, { agent: { kind: "sub", id: "a-hand-8", name: "executor" } })
  const r = await raw.handlers.tool_call({ toolName: "yield", input: { data: "{not json: Acceptance check" } }, raw.ctx)
  assert.equal(r?.block, true, "text that does not parse stays the raw report")
  assert.equal(raw.calls[0].steps[0].payloads[0].tool_input.message, "{not json: Acceptance check")
})

// --- 11. the bridge's own Stop continuation is not a new prompt ---
test("a Stop continuation does not run the prompt scripts again or rewrite the completion-gate baseline", async () => {
  const t = setup()
  await t.prompt("do it")
  const base = join(cache, "claude-hooks", `completion-gate-${t.sid}.base`)
  await sleep(250)
  writeFileSync(join(repo, "a.txt"), `a\n${t.sid}\n`)
  try {
    const r = await t.stop("All done. The change is complete and working.")
    assert.equal(r?.continue, true)
    // The Stop check leaves its own record of the turn; the continuation must not overwrite it.
    const before = readFileSync(base, "utf8")
    await sleep(30)
    const ran = t.calls.length
    // omp hands the continuation to before_agent_start as the prompt, exactly the text the bridge asked for.
    assert.equal(await t.prompt(r.additionalContext), undefined, "no reminders for the bridge's own text")
    assert.equal(t.calls.length, ran, "no script ran")
    assert.equal(readFileSync(base, "utf8"), before, "the baseline of the turn survives the continuation")
    // The marker is single use: the same text typed by a person later is a prompt.
    await t.prompt(r.additionalContext)
    assert.ok(t.calls.length > ran)
    // Similar but different text never matches.
    const t2 = setup()
    await t2.prompt("do it")
    await sleep(250)
    writeFileSync(join(repo, "a.txt"), `a\n${t2.sid}\nmore\n`)
    const r2 = await t2.stop("All done.")
    const n2 = t2.calls.length
    await t2.prompt(`${r2.additionalContext} please`)
    assert.ok(t2.calls.length > n2, "a typed text that merely contains the bridge's text is a person's prompt")
  } finally {
    git(repo, "checkout", "-q", "--", "a.txt")
  }
})

test("a continuation that arrives before the session's start context still gets it", async () => {
  const t = setup()
  await t.prompt("hello")
  await sleep(10)
  t.handlers.session_clear({}, t.ctx)
  writeFileSync(join(repo, "a.txt"), `a\n${t.sid}\n`)
  try {
    const r = await t.stop("Done")
    assert.equal(r?.continue, true)
    const out = await t.prompt(r.additionalContext)
    assert.match(messageText(out), /Context docs|context docs/i, "start context after a clear is still injected")
    assert.doesNotMatch(messageText(out), /Reply length cap/, "but no prompt reminders")
  } finally {
    git(repo, "checkout", "-q", "--", "a.txt")
  }
})
