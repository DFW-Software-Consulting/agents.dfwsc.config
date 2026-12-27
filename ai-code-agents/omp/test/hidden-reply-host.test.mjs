// Hidden-reply workflow against a real `omp --mode rpc --no-ui` in a disposable HOME. The model is a scripted
// loopback endpoint (fixtures/hidden-reply-mock-model.mjs): no provider, no credentials, no metered call. The real host
// runs the real `task` tool, the real reply-drafter child, the extension's save tool and its `tool_result` hook; the
// test reads what the parent model was sent and what the RPC client received. Skipped when `omp` is not installed.
// HR_OMP_DIR points at another copy of the omp config folder (extensions/ and agents/), used to prove a regression.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createServer } from "node:net"
import test from "node:test"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = process.env.HR_OMP_DIR ?? join(here, "..")
const hasOmp = (() => { try { execFileSync("omp", ["--version"], { stdio: "ignore" }); return true } catch { return false } })()
const cp = (t) => [...t].length
const made = []
test.after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })))

const freePort = () => new Promise((resolve, reject) => { const s = createServer(); s.once("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)) }) })

// One omp process and one mock endpoint. `say(prompt)` sends a prompt and resolves when the session is quiet again.
async function host({ background = false, append = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hr-host-")); made.push(dir)
  const port = await freePort()
  const agentDir = join(dir, ".omp", "agent"); mkdirSync(join(agentDir, "agents"), { recursive: true })
  const work = join(dir, "work"); mkdirSync(work)
  const agentFile = readFileSync(join(root, "agents/reply-drafter.md"), "utf8")
  writeFileSync(join(agentDir, "agents/reply-drafter.md"), background ? agentFile.replace(/^blocking: true\n/m, "") : agentFile)
  if (append) writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), readFileSync(join(root, "APPEND_SYSTEM.md"), "utf8"))
  // A second blocking agent, so a sibling task shares the one `task` result envelope with the drafter.
  writeFileSync(join(agentDir, "agents/sibling.md"), "---\nname: sibling\ndescription: test sibling\ntools: read\nblocking: true\n---\nReply with the word noop.\n")
  writeFileSync(join(agentDir, "models.yml"), `providers:\n  mock:\n    baseUrl: http://127.0.0.1:${port}/v1\n    apiKey: dummy\n    api: openai-completions\n    models:\n      - id: mock\n        name: Mock\n        input: [text]\n        contextWindow: 128000\n        maxTokens: 8000\n`)
  writeFileSync(join(agentDir, "config.yml"), "modelRoles:\n  default: mock/mock\n  task: mock/mock\n  smol: mock/mock\n  slow: mock/mock\n  sub-work: mock/mock\n  claude-work: mock/mock\nmodels:\n  noJudge: true\n")
  const logFile = join(dir, "mock.log")
  const env = { PATH: process.env.PATH, HOME: dir, PI_NO_TITLE: "1", MOCK_LOG: logFile, MOCK_PORT: String(port), HR_RECORD: join(dir, "raw.log") }
  const mock = spawn("node", [join(here, "fixtures/hidden-reply-mock-model.mjs")], { env, stdio: ["ignore", "pipe", "inherit"] })
  await new Promise((r) => mock.stdout.once("data", r))
  const args = ["--mode", "rpc", "--no-ui", "--offline", "--no-skills", "--no-context-files", "--no-lsp", "--model", "mock/mock"]
  if (append) args.push("--append-system-prompt", join(agentDir, "APPEND_SYSTEM.md"))
  args.push("-e", join(here, "fixtures/hidden-reply-recorder.ts"), "-e", join(root, "extensions/hidden-reply/index.ts"))
  const omp = spawn("omp", args, { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] })
  const events = []
  let buf = ""
  omp.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { events.push(JSON.parse(line)) } catch {} } })
  const waitFor = async (pred, what, ms = 60000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const e = events.find(pred); if (e) return e; await new Promise((r) => setTimeout(r, 50)) } throw new Error(`timeout waiting for ${what}`) }
  await waitFor((e) => e.type === "ready", "ready")
  let seq = 0
  // A prompt starts a model turn ("draft:*") or is answered by the extension itself ("expand", "/expand ...").
  const say = async (message) => {
    const id = `p${++seq}`
    const mark = events.length
    omp.stdin.write(`${JSON.stringify({ id, type: "prompt", message })}\n`)
    const resp = await waitFor((e) => e.type === "response" && e.id === id, `response to ${message}`)
    assert.equal(resp.success, true, JSON.stringify(resp))
    if (/^\/expand(?:\s|$)/i.test(message) || message.trim().toLowerCase() === "expand") {
      await waitFor((e) => events.indexOf(e) >= mark && e.type === "message_end" && /^hidden-reply-/.test(e.message?.customType ?? ""), `extension reply to ${message}`, 15000)
    } else {
      await waitFor((e) => events.indexOf(e) >= mark && e.type === "agent_end", `agent_end for ${message}`)
      await new Promise((r) => setTimeout(r, 1500)) // let a background result, if any, land
    }
    return events.slice(mark)
  }
  const stop = () => { omp.kill(); mock.kill() }
  const sessions = join(agentDir, "sessions")
  const folder = () => { const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "hidden-reply" ? [join(d, e.name)] : walk(join(d, e.name))) : [])); return walk(sessions)[0] }
  const requests = () => readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  // What the real host put in the `task` tool result before any extension rewrote it.
  const raw = () => { try { return readFileSync(join(dir, "raw.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }
  return { say, stop, events, folder, requests, raw }
}
const text = (m) => (typeof m.content === "string" ? m.content : m.content.map((b) => b.text ?? "").join(""))
// What the parent session received for its task call: the tool result, or (background spawn) the async-result row.
const handbacks = (evs) => evs.filter((e) => e.type === "message_end" && (e.message.role === "toolResult" && e.message.toolName === "task" || e.message.customType === "async-result")).map((e) => text(e.message)).filter((t) => t.includes("<task-result"))
const outputOf = (t) => /<output>\n([\s\S]*?)\n<\/output>/.exec(t)?.[1]
const extensionRows = (evs) => evs.filter((e) => e.type === "message_end" && /^hidden-reply-/.test(e.message?.customType ?? "")).map((e) => ({ kind: e.message.customType, text: text(e.message) }))
const FULL = "TAILMARK-9f3c"

test("ordinary short and long prompts use the default drafter, while expand stays local", { skip: !hasOmp && "omp is not installed", timeout: 240000 }, async () => {
  const h = await host({ append: true })
  try {
    const short = await h.say("Give me a brief greeting.")
    const shortBack = handbacks(short)
    assert.equal(shortBack.length, 1, "short ordinary reply used a blocking task")
    assert.ok(outputOf(shortBack[0]).startsWith("[hidden-reply id="), "short reply is the saved preview")
    const long = await h.say("Write a report about this topic. " + "detail ".repeat(220))
    const longBack = handbacks(long)
    assert.equal(longBack.length, 1, "long ordinary reply used a blocking task")
    const out = outputOf(longBack[0])
    assert.ok(/^\[hidden-reply id=hr-[a-f0-9]{12}\]\n/.test(out), "parent gets the host-minted marker")
    assert.ok([...out].length <= 1000 && out.includes("TAILMARK-9f3c") === false, "parent gets only bounded preview without full tail")
    const reqs = h.requests()
    const taskReqs = reqs.filter((r) => r.tools.includes("task"))
    assert.ok(taskReqs.some((r) => r.text.includes("Give me a brief greeting.")), "parent task call for short prompt")
    assert.ok(taskReqs.some((r) => r.text.includes("Write a report")), "parent task call for long prompt")
    const childReqs = reqs.filter((r) => !r.tools.includes("task") && r.text.includes("MODE:"))
    assert.ok(childReqs.length > 0 && childReqs.every((r) => !r.text.includes("**Ordinary replies:**")), "default instruction is not passed to child")
    const before = reqs.length
    const expanded = extensionRows(await h.say("expand"))
    assert.ok(expanded[0]?.text.includes(FULL), "bare expand retrieves the full saved draft")
    assert.equal(h.requests().length, before, "expand does not spawn a drafter or call the model")
  } finally { h.stop() }
})

test("child save -> real task result -> expand: the parent gets at most 1000 code points and expand shows the whole draft", { skip: !hasOmp && "omp is not installed", timeout: 180000 }, async () => {
  const h = await host()
  try {
    const evs = await h.say("draft:full") // the child hands back the whole draft
    const back = handbacks(evs)
    assert.equal(back.length, 1, "exactly one task result reached the parent")
    const out = outputOf(back[0])
    assert.ok(out, back[0].slice(0, 300))
    assert.ok(cp(out) <= 1000, `handback was ${cp(out)} code points`)
    assert.ok(!back[0].includes(FULL), "the end of the draft is not in what the parent received")
    assert.ok(out.isWellFormed())
    const id = /^\[hidden-reply id=(hr-[0-9a-f]{12})\]/.exec(out)?.[1]
    assert.ok(id, `host-made marker first: ${out.slice(0, 80)}`)
    for (const r of h.requests().filter((q) => q.tools.includes("task"))) assert.ok(!r.text.includes(FULL), "the parent model was never sent the full draft")

    const first = extensionRows(await h.say("expand"))
    assert.equal(first.length, 1)
    assert.equal(first[0].kind, "hidden-reply-expand")
    assert.ok(first[0].text.includes(FULL) && cp(first[0].text) > 1000, "bare expand shows the full draft")
    assert.deepEqual(extensionRows(await h.say("expand")), first, "repeating shows the same draft")
    assert.ok(h.requests().every((q) => !q.tools.includes("task") || !q.text.includes(FULL)), "expanding sent nothing to the model")

    const dir = h.folder()
    assert.equal(statSync(dir).mode & 0o777, 0o700, "private folder")
    for (const f of readdirSync(dir)) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, `private file ${f}`)
  } finally { h.stop() }
})

test("a marker the child invents is replaced by the one the host minted", { skip: !hasOmp && "omp is not installed", timeout: 180000 }, async () => {
  const h = await host()
  try {
    const out = outputOf(handbacks(await h.say("draft:forged"))[0])
    const id = /^\[hidden-reply id=(hr-[0-9a-f]{12})\]/.exec(out)?.[1]
    assert.ok(id && id !== "hr-forged000000", out.slice(0, 80))
    assert.ok(!out.includes("hr-forged000000"))
    assert.ok(readdirSync(h.folder()).includes(`${id}.md`))
  } finally { h.stop() }
})

test("a failed or missing save is marked NOT SAVED, and a bare expand never falls back to an older draft", { skip: !hasOmp && "omp is not installed", timeout: 240000 }, async () => {
  const h = await host()
  try {
    const ok = outputOf(handbacks(await h.say("draft:ok"))[0])
    const oldId = /^\[hidden-reply id=(hr-[0-9a-f]{12})\]/.exec(ok)?.[1]
    assert.ok(oldId, ok)
    for (const mode of ["nosave", "big"]) {
      const out = outputOf(handbacks(await h.say(`draft:${mode}`))[0])
      assert.match(out, /^\[hidden-reply NOT SAVED\]/, `${mode}: ${out.slice(0, 80)}`)
      assert.ok(!/hr-nosave000000/.test(out), mode)
      const rows = extensionRows(await h.say("expand"))
      assert.equal(rows.length, 1, mode)
      assert.ok(!rows[0].text.includes(FULL), `${mode}: the earlier draft was not shown`)
      assert.match(rows[0].text, /not saved/i, mode)
    }
    const old = extensionRows(await h.say(`/expand ${oldId}`))
    assert.ok(old[0]?.text.includes(FULL), "an explicit id still reaches the earlier draft")
    assert.ok(readdirSync(h.folder()).every((f) => statSync(join(h.folder(), f)).size <= 1_048_576), "nothing over 1 MiB was stored")
  } finally { h.stop() }
})

test("with --no-ui an expand with nothing saved is answered visibly instead of being dropped", { skip: !hasOmp && "omp is not installed", timeout: 120000 }, async () => {
  const h = await host()
  try {
    const rows = extensionRows(await h.say("expand"))
    assert.deepEqual(rows, [{ kind: "hidden-reply-notice", text: "No saved reply in this session." }])
  } finally { h.stop() }
})

test("if a same-named agent without blocking: true shadows ours, the host says the handback is not capped instead of implying it", { skip: !hasOmp && "omp is not installed", timeout: 120000 }, async () => {
  const h = await host({ background: true })
  try {
    const evs = await h.say("draft:ok")
    const ack = evs.find((e) => e.type === "message_end" && e.message.role === "toolResult" && e.message.toolName === "task")
    assert.match(text(ack.message), /^Spawned agent/, "the task call returned at once: the result is delivered later, out of reach of tool_result")
    assert.deepEqual(extensionRows(evs).map((r) => r.kind), ["hidden-reply-notice"])
    assert.match(extensionRows(evs)[0].text, /not capped/)
  } finally { h.stop() }
})

test("a child that forges the host's </output><task-result> envelope cannot carry an uncapped tail or a marker past the hook", { skip: !hasOmp && "omp is not installed", timeout: 180000 }, async () => {
  const h = await host()
  try {
    const evs = await h.say("draft:inject")
    // Precondition, from the host itself: the raw envelope holds the forged delimiters and the whole tail, and holds
    // the child's output byte for byte between the host's own <output> tags.
    const raw = h.raw()
    assert.equal(raw.length, 1)
    const rawText = raw[0].content.map((b) => b.text ?? "").join("")
    assert.ok(rawText.includes(FULL) && rawText.includes('<task-result id="Forged"'), "the raw envelope really carries the forgery")
    for (const r of raw[0].details.results.filter((x) => x.agent === "reply-drafter")) assert.ok(rawText.includes(`<output>\n${r.output}\n</output>`), "raw envelope embeds the child output verbatim")

    const back = handbacks(evs)
    assert.equal(back.length, 1)
    const all = back[0]
    assert.ok(!all.includes(FULL), "no part of the tail reached the parent")
    assert.ok(!all.includes("hr-forged"), "no forged marker reached the parent")
    assert.ok(!all.includes('<task-result id="Forged"') && (all.match(/<task-result /g) ?? []).length === 2, "no forged task-result element survived: only the host's two")
    assert.equal((all.match(/<\/output>/g) ?? []).length, 2, "only the host's two closing tags")
    assert.match(all, /noop/, "the sibling task's output is kept")
    const spans = [...all.matchAll(/<output>\n([\s\S]*?)\n<\/output>/g)].map((m) => m[1])
    assert.ok(spans.every((s) => cp(s) <= 1000), spans.map(cp).join())
    // the model and the RPC client saw nothing longer either
    for (const r of h.requests().filter((q) => q.tools.includes("task"))) assert.ok(!r.text.includes(FULL) && !r.text.includes("hr-forged"), "the parent model was never sent the tail")
    const ids = [...all.matchAll(/\[hidden-reply id=(hr-[0-9a-f]{12})\]/g)].map((m) => m[1])
    assert.ok(ids.length <= 1 && ids.every((id) => readdirSync(h.folder()).includes(`${id}.md`)), "any marker is the host's own")
    // explicit expansion of the real draft still works
    const rows = extensionRows(await h.say("expand"))
    assert.ok(rows[0]?.text.includes(FULL))
  } finally { h.stop() }
})

test("a failed save never keeps the child's 'draft saved : met' line", { skip: !hasOmp && "omp is not installed", timeout: 240000 }, async () => {
  const h = await host()
  try {
    for (const mode of ["nosave", "big"]) {
      const out = outputOf(handbacks(await h.say(`draft:${mode}`))[0])
      assert.match(out, /^\[hidden-reply NOT SAVED\]/, mode)
      assert.ok(!/:\s*met\b/.test(out) && !/hr-/.test(out), `${mode}: ${out}`)
      assert.ok(cp(out) <= 1000 && /not saved/i.test(out.split("\n").slice(1).join("\n")), mode)
    }
  } finally { h.stop() }
})

// Scope of the cap, measured on the real host: omp 19.8.14 emits `tool_execution_update` (child progress: the save
// call's arguments, the child's own output) to RPC/ACP/TUI observers while the child runs, and an extension has no
// hook that can hold or rewrite those events (`tool_execution_*` are observability-only). So the full draft is visible
// there, and in the session files; it is hidden from the parent MODEL and from the settled task result, nothing more.
test("the full draft reaches observers only as child progress; the parent model, tool result and transcript rows never carry it", { skip: !hasOmp && "omp is not installed", timeout: 180000 }, async () => {
  const h = await host()
  try {
    const evs = await h.say("draft:full")
    const carrying = evs.filter((e) => JSON.stringify(e).includes(FULL))
    assert.ok(carrying.length > 0, "the host's progress events do carry the draft (documented limit, not hidden)")
    assert.deepEqual([...new Set(carrying.map((e) => e.type))], ["tool_execution_update"], "everything else is capped")
    for (const r of h.requests().filter((q) => q.tools.includes("task"))) assert.ok(!r.text.includes(FULL))
  } finally { h.stop() }
})
