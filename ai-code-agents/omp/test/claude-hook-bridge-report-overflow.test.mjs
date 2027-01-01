// An over-long subagent report in omp: saved to a file and passed on shortened, but only when the real hand-back
// script faults nothing except its length. Everything goes through the handlers makeExtension registers on a fake
// `pi`, with the real scripts, a temp HOME and temp state and cache folders. HO_OMP_DIR points at another copy of the
// omp folder, used to run these against the code before the change.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = process.env.HO_OMP_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(ompRoot, "extensions/claude-hook-bridge/bridge.ts"))
const { decideGate } = await import(join(ompRoot, "extensions/delegate-gate/decide.ts"))

const home = realpathSync(mkdtempSync(join(tmpdir(), "bridge-overflow-")))
mkdirSync(join(home, ".claude"))
const work = join(home, "work")
mkdirSync(work)
const baseEnv = { ...process.env, HOME: home, XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state") }
for (const k of Object.keys(baseEnv)) if (/^(CLAUDE_|OMP_)/.test(k)) delete baseEnv[k]
const LIMIT = 1200
baseEnv.CLAUDE_HANDBACK_MAX_CHARS = String(LIMIT)
test.after(() => rmSync(home, { recursive: true, force: true }))

const size = (s) => [...s].length
let n = 0
function setup({ env = {}, agent } = {}) {
  const handlers = {}
  const sent = []
  const sid = `sess-${++n}`
  const scriptEnv = { ...baseEnv, XDG_STATE_HOME: join(home, `state-${n}`), ...env }
  makeExtension({ env: {}, scriptEnv })({ on: (e, fn) => (handlers[e] = fn), sendMessage: (m) => sent.push(m) })
  const ctx = { cwd: work, hasUI: false, agent: agent ?? { kind: "sub", id: `agent-${n}`, name: "executor" }, sessionManager: { getSessionId: () => sid } }
  const yieldCall = (data, extra = {}) => handlers.tool_call({ toolName: "yield", input: { data, ...extra } }, ctx)
  const message = (text) => ({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text }] })
  // omp's order: assistant_message may replace the content, turn_end then sees the message as kept.
  const finish = async (text) => {
    const m = message(text)
    const r = await handlers.assistant_message({ type: "assistant_message", message: structuredClone(m) }, ctx)
    const kept = r?.content ? { ...m, content: r.content } : m
    await handlers.turn_end({ type: "turn_end", message: kept, toolResults: [] }, ctx)
    return { replaced: r?.content, text: kept.content.find((p) => p.type === "text").text }
  }
  const root = join(scriptEnv.XDG_STATE_HOME, "dfwsc-handback")
  const files = () => (existsSync(root) && lstatSync(root).isDirectory() ? readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".md")) : [])
  return { handlers, ctx, sid, sent, yieldCall, finish, root, files, scriptEnv }
}

const filler = Array.from({ length: 150 }, (_, i) => `detail line ${i} ünï 🎉 padding padding`).join("\n")
const EVIDENCE = [
  "the deploy step failed on the second host",
  "- the e2e run was not verified here",
  "permission denied when writing the cache",
  "## Open questions",
  "- which region?",
  "Acceptance check",
  "- tests pass : met : ran suite, 14 passed",
  "- push : not met : blocked by merge gate",
  "  which needs the owner",
  "Context docs: none in this repo",
]
const long = `Outcome: fixed it.\n${filler}\n${EVIDENCE.slice(0, 5).join("\n")}\n\n${EVIDENCE.slice(5, 9).join("\n")}\n\n${EVIDENCE[9]}`
const pathIn = (short) => /, in (.+)\]$/m.exec(short)?.[1]

function assertShort(t, short, original) {
  const lines = short.split("\n")
  const path = pathIn(short)
  assert.ok(lines[0].startsWith("[Shortened by a hook"), lines[0])
  assert.ok(lines[0].includes(`${size(original)} characters, ${Buffer.byteLength(original)} bytes`), lines[0])
  assert.ok(size(short) <= LIMIT, `${size(short)}`)
  assert.equal(readFileSync(path, "utf8"), original)
  assert.equal(dirname(dirname(path)), t.root)
  assert.equal(basename(dirname(path)), `s-${t.sid}`)
  assert.deepEqual([t.root, dirname(path), path].map((p) => statSync(p).mode & 0o777), [0o700, 0o700, 0o600])
  return path
}

test("yield: a long valid report goes on shortened, marked, with its evidence verbatim and the full text in a file", async () => {
  const t = setup()
  const r = await t.yieldCall(long, { type: "result" })
  assert.equal(r?.block, undefined, r?.reason)
  assert.equal(r.input.type, "result")
  const short = r.input.data
  assertShort(t, short, long)
  for (const line of ["Outcome: fixed it.", "detail line 0 ünï 🎉 padding padding", ...EVIDENCE]) assert.ok(short.split("\n").includes(line), line)
})

test("yield: an object or JSON-string report keeps its shape; two reports are handled as before", async () => {
  const obj = await setup().yieldCall({ report: long, count: 3 })
  assert.equal(obj.input.data.count, 3)
  assert.match(obj.input.data.report, /^\[Shortened by a hook/)
  const json = await setup().yieldCall(JSON.stringify({ report: long }))
  assert.match(JSON.parse(json.input.data).report, /^\[Shortened by a hook/)
  const t = setup()
  const two = await t.yieldCall({ a: long, b: "more" })
  assert.equal(two.block, true)
  assert.match(two.reason, /the limit is 1200/)
  assert.deepEqual(t.files(), [])
})

test("plain final message: assistant_message replaces only the text, and turn_end accepts what is left", async () => {
  const t = setup()
  const r = await t.finish(long)
  assert.ok(r.replaced, "the message was replaced")
  assert.deepEqual(r.replaced[0], { type: "thinking", thinking: "hidden" })
  assertShort(t, r.text, long)
  assert.deepEqual(t.sent, [])
})

test("the main agent's messages are never rewritten", async () => {
  const t = setup({ agent: { kind: "main", id: "m", name: "main" } })
  const r = await t.handlers.assistant_message({ type: "assistant_message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: long }] } }, t.ctx)
  assert.equal(r, undefined)
  assert.deepEqual(t.files(), [])
})

test("long and incomplete is sent back for the missing part, not the length, and nothing is saved", async () => {
  for (const [bad, want] of [
    [`${filler}\nContext docs: none`, /no 'Acceptance check' section/],
    [`${filler}\nAcceptance check\n- a : met\nContext docs: none`, /no evidence/],
    [`${filler}\nAcceptance check\n- a : met : ran it`, /no 'Context docs:' line/],
  ]) {
    const t = setup()
    const r = await t.yieldCall(bad)
    assert.equal(r.block, true)
    assert.match(r.reason, want)
    assert.match(r.reason, /attempt 1 of 2/)
    assert.doesNotMatch(r.reason, /the limit is/)
    const p = setup()
    assert.equal((await p.finish(bad)).replaced, undefined)
    assert.match(p.sent[0].content, want)
    assert.doesNotMatch(p.sent[0].content, /the limit is/)
    assert.deepEqual([t.files(), p.files()], [[], []])
  }
})

async function sentBackForLength(t, report) {
  const r = await t.yieldCall(report)
  assert.equal(r.block, true)
  assert.match(r.reason, /the limit is 1200/)
  const m = await t.finish(report)
  assert.equal(m.replaced, undefined)
  assert.match(t.sent[0].content, /the limit is 1200/)
  return r.reason
}

test("flagged lines that do not fit: sent back for length, as before", async () => {
  const t = setup()
  await sentBackForLength(t, `${Array.from({ length: 60 }, (_, i) => `step ${i} failed with an error`).join("\n")}\nAcceptance check\n- a : met : e\nContext docs: none`)
  assert.deepEqual(t.files(), [])
})

test("secret-looking text is never written and not echoed", async () => {
  const t = setup()
  const fake = `ghp_${"a".repeat(36)}`
  const reason = await sentBackForLength(t, `${long}\ntoken ${fake}`)
  assert.ok(!reason.includes(fake))
  assert.deepEqual(t.files(), [])
})

test("any save failure: sent back for length, and nothing goes through a link", async () => {
  const notDir = join(home, "not-a-dir")
  writeFileSync(notDir, "x")
  await sentBackForLength(setup({ env: { XDG_STATE_HOME: notDir } }), long)
  const repo = join(home, "some-repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  await sentBackForLength(setup({ env: { XDG_STATE_HOME: join(repo, "state") } }), long)
  assert.ok(!existsSync(join(repo, "state", "dfwsc-handback")))
  const evil = join(home, "evil")
  mkdirSync(evil)
  const linked = join(home, "linked-root")
  mkdirSync(linked)
  symlinkSync(evil, join(linked, "dfwsc-handback"))
  await sentBackForLength(setup({ env: { XDG_STATE_HOME: linked } }), long)
  const t = setup()
  mkdirSync(t.root, { recursive: true })
  symlinkSync(evil, join(t.root, `s-${t.sid}`))
  await sentBackForLength(t, long)
  assert.deepEqual(readdirSync(evil), [])
})

test("ids cannot leave the report folder, and a second report never overwrites the first", async () => {
  const t = setup({ agent: { kind: "sub", id: "../../../etc/x", name: "executor" } })
  t.ctx.sessionManager.getSessionId = () => "../.."
  const a = pathIn((await t.yieldCall(long)).input.data)
  const b = pathIn((await t.yieldCall(long)).input.data)
  assert.equal(dirname(dirname(realpathSync(a))), realpathSync(t.root))
  assert.notEqual(a, b)
})

test("gate off: a long report passes untouched and nothing is saved", async () => {
  const t = setup({ env: { CLAUDE_ACCEPTANCE_GATE: "off" } })
  assert.equal(await t.yieldCall(long), undefined)
  assert.equal((await t.finish(long)).replaced, undefined)
  assert.deepEqual(t.files(), [])
})

test("the send-back count is as before: a pass resets it, and a long valid report is shortened after two send-backs", async () => {
  const t = setup()
  for (const attempt of [1, 2]) assert.match((await t.yieldCall("bad")).reason, new RegExp(`attempt ${attempt} of 2`))
  assert.match((await t.yieldCall(long)).input.data, /^\[Shortened by a hook/)
  assert.match((await t.yieldCall("bad")).reason, /attempt 1 of 2/)
})

test("the limit is counted in characters, and a 3 MB report is saved whole", async () => {
  const head = "Acceptance check\n- a : met : e\nContext docs: none\n"
  const exact = head + "é".repeat(LIMIT - size(head))
  const t = setup()
  assert.equal(await t.yieldCall(exact), undefined)
  assert.match((await t.yieldCall(`${exact}é`)).input.data, /^\[Shortened by a hook/)
  const big = `${"y".repeat(79)}\n`.repeat(40_000) + long
  assertShort(t, (await t.yieldCall(big)).input.data, big)
})

test("old reports expire; other files and links are left alone", async () => {
  const t = setup()
  const old = new Date(Date.now() - 30 * 86_400_000)
  const put = (rel) => {
    mkdirSync(dirname(join(t.root, rel)), { recursive: true })
    writeFileSync(join(t.root, rel), "x")
    utimesSync(join(t.root, rel), old, old)
    return join(t.root, rel)
  }
  const gone = [put("s-old/report-a.md"), put("s-mixed/report-b.md")]
  const kept = [put("s-mixed/notes.txt"), put("other/report-c.md")]
  const target = join(home, "target")
  writeFileSync(target, "keep")
  utimesSync(target, old, old)
  symlinkSync(target, join(t.root, "s-mixed/report-link.md"))
  utimesSync(join(t.root, "s-old"), old, old)
  await t.yieldCall(long)
  assert.deepEqual(gone.map((p) => existsSync(p)), [false, false])
  assert.deepEqual([...kept, target, join(t.root, "s-mixed/report-link.md")].map((p) => existsSync(p)), [true, true, true, true])
})

test("the parent can open the file the way the copy says: the delegate gate and the read gate allow it", async () => {
  const t = setup()
  const short = (await t.yieldCall(long)).input.data
  const path = pathIn(short)
  assert.ok(short.split("\n").at(-1).includes(`read ${path}:1-200`), short)
  const input = { path: `${path}:1-200` }
  assert.equal(decideGate({ tool: "read", input, agentKind: "main", env: {}, now: Date.now() }).block, false)
  const main = setup({ agent: { kind: "main", id: "m", name: "main" } })
  const r = await main.handlers.tool_call({ toolName: "read", input }, main.ctx)
  assert.equal(r?.block, undefined, r?.reason)
})

test("a subagent's start text says what omp does with a long report", async () => {
  const t = setup()
  const r = await t.handlers.before_agent_start({ type: "before_agent_start", reason: "prompt", prompt: "go", systemPrompt: [] }, t.ctx)
  assert.match(r.message.content, /at most 1200 characters; a longer one that passes every other check is shortened/)
})

test("a label line inside the Acceptance check does not end it, and a bare 'Open questions' list is kept", async () => {
  const t = setup()
  const tail = ["Open questions", "- which region?", "- who owns it?", "Acceptance check", "- a : met : ran it", "Evidence:", "- b : met : ran that, ok", "Context docs: none"]
  const short = (await t.yieldCall(`${filler}\n${tail.join("\n")}`)).input.data
  for (const line of tail) assert.ok(short.split("\n").includes(line), line)
})

test("if the throwaway state folder cannot be made, the report is still checked as before", async () => {
  const before = process.env.TMPDIR
  process.env.TMPDIR = join(home, "no-such-tmp")
  try {
    const t = setup()
    await sentBackForLength(t, long)
    assert.match((await setup().yieldCall(`${filler}\nContext docs: none`)).reason, /Acceptance check/)
  } finally {
    if (before === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = before
  }
})
