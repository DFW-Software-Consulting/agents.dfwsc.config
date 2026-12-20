// Free-model watch: classification, diff against saved state, failure handling, the lock, `use`, and the
// session-start extension. Everything runs on fixtures and temp dirs; nothing touches the network or the live config.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const dir = join(ompRoot, "extensions/free-model-watch")
const W = await import(join(dir, "watch.mjs"))
const { makeExtension } = await import(join(dir, "index.ts"))

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)
const HOUR = 3600 * 1000
const tmp = () => mkdtempSync(join(tmpdir(), "fmw-"))

// ---- fixtures -------------------------------------------------------------------------------------------
const model = (id, name, price, over = {}) => ({
  id, name, type: "chat", cost: { text: { input: { price, cache: { read: price } }, output: { price } } }, ...over,
})
const goTraining = (training) => ({ go: { training } })
const BASE = [
  model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1214", 0.15),
  model("subq-savant-1.4-free", "SubQ Savant 1.4 Free", 0, goTraining(false)),
  model("iceman-contributor-free", "Iceman Contributor Free", 0, goTraining(true)),
  model("beam-contributor", "Beam Contributor", 0, goTraining(true)),
  model("text-embedding-3-small", "text-embedding-3-small", 0, { type: "embedding" }),
  model("jev-1.14", "Jev 1.14", 0, { type: "decision" }),
]
const DOCS_ITEMS = {
  "SubQ Savant 1.4 Free": "Free for a limited time. No data training: your prompts and completions are not used to train models, but requests are retained.",
  "Iceman Contributor Free": "Free for a limited time in exchange for permission to use your prompts and completions to improve the model.",
  "Beam Contributor": "Free in exchange for permission to use your prompts and completions to train models.",
  "Muse Ember 1.1": "No data training: your prompts and completions are not used to train models. Data is retained for 30 days.",
}
const docs = (items = DOCS_ITEMS) =>
  `<html><body><h2 id="privacy">Privacy</h2><table><tr><td>x</td></tr></table><ul>${Object.entries(items)
    .map(([k, v]) => `<li><strong>${k}:</strong> ${v}</li>`)
    .join("")}</ul></body></html>`

const resp = (body, ok = true, status = 200) => ({
  ok, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)), json: async () => (typeof body === "string" ? JSON.parse(body) : body),
})
const fakeFetch = ({ models = BASE, html = docs(), fail } = {}) => async (url) => {
  if (fail) throw new Error(fail)
  return String(url).includes("/docs/") ? resp(html) : resp({ object: "list", data: models })
}
const CONFIG = `# my config
modelRoles:
  default: anthropic/claude-opus-5-5:high
  # small workers
  sub-small: opencode-go/subq-savant-1.4-free
  sub-work: openai-codex/gpt-6.2-sol
retry:
  fallbackChains:
    opencode-go/subq-savant-1.4-free: [ opencode-go/deepseek-v4.1-flash ]
    openai-codex/gpt-6-luna: [ anthropic/claude-haiku-5-5 ]
modelPresets:
  p1:
    modelRoles:
      sub-small: openai-codex/gpt-6-luna
  p2:
    modelRoles:
      sub-small: opencode-go/subq-savant-1.4-free
`
const setup = (config = CONFIG) => {
  const stateDir = join(tmp(), "state")
  const configPath = join(tmp(), "config.yml")
  writeFileSync(configPath, config)
  return { stateDir, configPath }
}
const run = (s, fetchImpl, now = NOW, extra = {}) => W.runCheck({ ...s, fetchImpl, now, ...extra })
const state = (s) => JSON.parse(readFileSync(join(s.stateDir, "state.json"), "utf8"))

// ---- classification ---------------------------------------------------------------------------------------
test("a baseline run records free chat models only, with their terms; embeddings and decision models are skipped", async () => {
  const s = setup()
  const r = await run(s, fakeFetch())
  assert.equal(r.ok, true)
  const st = state(s)
  assert.deepEqual(Object.keys(st.models).sort(), ["beam-contributor", "iceman-contributor-free", "subq-savant-1.4-free"])
  assert.equal(st.models["subq-savant-1.4-free"].terms, "no-training")
  assert.equal(st.models["iceman-contributor-free"].terms, "trains")
  assert.equal(st.models["beam-contributor"].terms, "trains")
  assert.deepEqual(st.news, [], "the first run is a baseline, not news")
})

test("a contributor model is trains even when the docs say no data training", async () => {
  const s = setup()
  const items = { ...DOCS_ITEMS, "Beam Contributor": "No data training: your prompts are not used to train models." }
  await run(s, fakeFetch({ html: docs(items) }))
  assert.equal(state(s).models["beam-contributor"].terms, "trains")
})

test("a free model with no docs entry or unclear text is unknown, never no-training", async () => {
  const s = setup()
  const models = [...BASE, model("mystery-free", "Mystery Free", 0), model("vague-free", "Vague Free", 0, goTraining(false))]
  const items = { ...DOCS_ITEMS, "Vague Free": "Free for a while." }
  await run(s, fakeFetch({ models, html: docs(items) }))
  assert.equal(state(s).models["mystery-free"].terms, "unknown")
  assert.equal(state(s).models["vague-free"].terms, "unknown")
})

test("docs saying no-training while the model list says training: true is unknown", async () => {
  const s = setup()
  const models = BASE.map((m) => (m.id === "subq-savant-1.4-free" ? { ...m, ...goTraining(true) } : m))
  await run(s, fakeFetch({ models }))
  assert.equal(state(s).models["subq-savant-1.4-free"].terms, "unknown")
})

// ---- diff -------------------------------------------------------------------------------------------------
test("a new free model, a gone model and a terms change are recorded as news", async () => {
  const s = setup()
  await run(s, fakeFetch())
  const models = [
    ...BASE.filter((m) => m.id !== "iceman-contributor-free"),
    model("muse-ember-1.1-free", "Muse Ember 1.1", 0, goTraining(false)),
  ].map((m) => (m.id === "beam-contributor" ? { ...m, ...goTraining(false) } : m))
  const items = { ...DOCS_ITEMS, "Beam Contributor": "No data training." }
  const r = await run(s, fakeFetch({ models, html: docs(items) }), NOW + HOUR)
  const kinds = r.news.map((n) => `${n.kind}:${n.id}`).sort()
  assert.deepEqual(kinds, ["gone:iceman-contributor-free", "new:muse-ember-1.1-free"])
  assert.equal(state(s).models["beam-contributor"].terms, "trains", "contributor stays trains, so no terms change")
  assert.equal(r.news.find((n) => n.kind === "new").terms, "no-training")
})

test("terms changing on a kept model is a changed-terms news item", async () => {
  const s = setup()
  await run(s, fakeFetch())
  const items = { ...DOCS_ITEMS, "SubQ Savant 1.4 Free": "Free in exchange for permission to use your prompts to improve the model." }
  const models = BASE.map((m) => (m.id === "subq-savant-1.4-free" ? { ...m, ...goTraining(true) } : m))
  const r = await run(s, fakeFetch({ models, html: docs(items) }), NOW + HOUR)
  assert.deepEqual(r.news.map((n) => [n.kind, n.id, n.from, n.to]), [["changed", "subq-savant-1.4-free", "no-training", "trains"]])
})

test("the current sub-small model going away, becoming paid or changing terms is flagged", async () => {
  const s = setup()
  await run(s, fakeFetch())
  assert.equal(state(s).current.status, "ok")
  const gone = await run(s, fakeFetch({ models: BASE.filter((m) => m.id !== "subq-savant-1.4-free") }), NOW + HOUR)
  assert.equal(state(s).current.status, "gone")
  assert.ok(gone.news.some((n) => n.kind === "current" && n.status === "gone"))
  const paid = await run(s, fakeFetch({ models: BASE.map((m) => (m.id === "subq-savant-1.4-free" ? model(m.id, m.name, 0.2) : m)) }), NOW + 2 * HOUR)
  assert.equal(state(s).current.status, "not-free")
  assert.ok(paid.news.some((n) => n.kind === "current" && n.status === "not-free"))
})

test("a run with nothing new adds no news and does not repeat the current-model flag", async () => {
  const s = setup()
  await run(s, fakeFetch({ models: BASE.filter((m) => m.id !== "subq-savant-1.4-free") }))
  const again = await run(s, fakeFetch({ models: BASE.filter((m) => m.id !== "subq-savant-1.4-free") }), NOW + HOUR)
  assert.deepEqual(again.news, [])
})

// ---- failures ---------------------------------------------------------------------------------------------
test("a failed fetch keeps the last good state, records the failure and does not call every model gone", async () => {
  const s = setup()
  await run(s, fakeFetch())
  const before = state(s)
  const r = await run(s, fakeFetch({ fail: "network down" }), NOW + 7 * HOUR)
  assert.equal(r.ok, false)
  const after = state(s)
  assert.deepEqual(after.models, before.models)
  assert.equal(after.checkedAt, before.checkedAt)
  assert.equal(after.lastFailure.message, "network down")
  assert.equal(after.nextTryAfter, NOW + 7 * HOUR + 30 * 60 * 1000)
  assert.deepEqual(after.news, before.news)
})

test("an empty or unparseable list or docs page is a failure, not an all-gone result", async () => {
  for (const bad of [fakeFetch({ models: [] }), fakeFetch({ html: "<html>nothing</html>" }), async () => resp("not json {")]) {
    const s = setup()
    await run(s, fakeFetch())
    const r = await run(s, bad, NOW + HOUR)
    assert.equal(r.ok, false)
    assert.equal(Object.keys(state(s).models).length, 3)
  }
})

test("a failure with no earlier state writes a failure-only state and a failed CLI exit is non-zero", async () => {
  const s = setup()
  const r = await run(s, fakeFetch({ fail: "boom" }))
  assert.equal(r.ok, false)
  assert.equal(state(s).checkedAt, null)
  assert.ok(state(s).lastFailure)
})

test("the check gives up after the overall timeout and records it as a failure", async () => {
  const s = setup()
  const hang = (_url, { signal }) => new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))))
  const r = await run(s, hang, NOW, { timeoutMs: 50 })
  assert.equal(r.ok, false)
  assert.match(state(s).lastFailure.message, /timed out|aborted/i)
})

// ---- when to check ------------------------------------------------------------------------------------------
test("shouldCheck: no state or an old success starts a check, a fresh one skips it, a recent failure waits 30 minutes", () => {
  assert.equal(W.shouldCheck(null, NOW), true)
  assert.equal(W.shouldCheck({ checkedAt: NOW - HOUR }, NOW), false)
  assert.equal(W.shouldCheck({ checkedAt: NOW - 7 * HOUR }, NOW), true)
  assert.equal(W.shouldCheck({ checkedAt: NOW - 7 * HOUR, nextTryAfter: NOW + 1000 }, NOW), false)
  assert.equal(W.shouldCheck({ checkedAt: NOW - 7 * HOUR, nextTryAfter: NOW - 1 }, NOW), true)
  assert.equal(W.shouldCheck({ checkedAt: null, nextTryAfter: NOW + 1000 }, NOW), false)
})

// ---- lock -------------------------------------------------------------------------------------------------
test("two checks started together run one fetch; the other reports it was locked", async () => {
  const s = setup()
  let calls = 0
  const slow = async (url) => {
    calls++
    await new Promise((r) => setTimeout(r, 100))
    return fakeFetch()(url)
  }
  const [a, b] = await Promise.all([run(s, slow), run(s, slow)])
  assert.equal(calls, 2, "one run fetches the list and the docs page (two requests)")
  assert.deepEqual([a.skipped, b.skipped].filter(Boolean), ["locked"])
  assert.equal([a, b].filter((r) => r.ok && !r.skipped).length, 1)
  assert.equal(existsSync(join(s.stateDir, "check.lock")), false, "the lock is released")
})

test("a stale lock (dead owner, or too old) is recovered", async () => {
  for (const lock of [{ pid: 2 ** 22 + 12345, at: NOW }, { pid: process.pid, at: NOW - 10 * 60 * 1000 }]) {
    const s = setup()
    mkdirSync(s.stateDir, { recursive: true })
    writeFileSync(join(s.stateDir, "check.lock"), JSON.stringify(lock))
    const r = await run(s, fakeFetch())
    assert.equal(r.ok, true, JSON.stringify(lock))
  }
})

test("a fresh lock held by a live process is respected", async () => {
  const s = setup()
  mkdirSync(s.stateDir, { recursive: true })
  writeFileSync(join(s.stateDir, "check.lock"), JSON.stringify({ pid: process.pid, at: NOW }))
  const r = await run(s, fakeFetch())
  assert.equal(r.skipped, "locked")
})

test("state is written atomically: no temp files are left behind", async () => {
  const s = setup()
  await run(s, fakeFetch())
  assert.deepEqual(readdirSync(s.stateDir).filter((f) => f.includes(".tmp")), [])
})

// ---- use --------------------------------------------------------------------------------------------------
const baselined = async (config) => {
  const s = setup(config)
  await run(s, fakeFetch({ models: [...BASE, model("muse-ember-1.1-free", "Muse Ember 1.1", 0, goTraining(false)), model("odd-free", "Odd Free", 0)] }))
  return s
}

test("use switches only opencode-go sub-small roles, copies the fallback chain, keeps everything else and backs up first", async () => {
  const s = await baselined()
  const r = W.useModel({ ...s, model: "muse-ember-1.1-free", now: NOW })
  const out = readFileSync(s.configPath, "utf8")
  assert.equal(r.changed.length, 2)
  const expected = CONFIG
    .replace("  sub-small: opencode-go/subq-savant-1.4-free", "  sub-small: opencode-go/muse-ember-1.1-free")
    .replace("      sub-small: opencode-go/subq-savant-1.4-free", "      sub-small: opencode-go/muse-ember-1.1-free")
    .replace("    opencode-go/subq-savant-1.4-free: [ opencode-go/deepseek-v4.1-flash ]\n", "    opencode-go/subq-savant-1.4-free: [ opencode-go/deepseek-v4.1-flash ]\n    opencode-go/muse-ember-1.1-free: [ opencode-go/deepseek-v4.1-flash ]\n")
  assert.equal(out, expected)
  assert.equal(readFileSync(r.backup, "utf8"), CONFIG)
  assert.ok(out.includes("# my config") && out.includes("# small workers"))
  assert.ok(out.includes("sub-small: openai-codex/gpt-6-luna"), "a non-opencode-go sub-small is untouched")
})

test("use refuses trains and unknown models unless the matching flag is given, and leaves the file alone", async () => {
  const s = await baselined()
  for (const [id, flag] of [["iceman-contributor-free", "allowTrains"], ["beam-contributor", "allowTrains"], ["odd-free", "allowUnknown"]]) {
    assert.throws(() => W.useModel({ ...s, model: id, now: NOW }), /refus/i, id)
    assert.equal(readFileSync(s.configPath, "utf8"), CONFIG)
    const wrong = flag === "allowTrains" ? { allowUnknown: true } : { allowTrains: true }
    assert.throws(() => W.useModel({ ...s, model: id, now: NOW, ...wrong }), /refus/i, `${id} with the wrong flag`)
  }
  W.useModel({ ...s, model: "odd-free", now: NOW, allowUnknown: true })
  assert.match(readFileSync(s.configPath, "utf8"), /sub-small: opencode-go\/odd-free/)
})

test("use refuses a model that is not in the saved free list, and a config whose sub-small is not opencode-go", async () => {
  const s = await baselined()
  assert.throws(() => W.useModel({ ...s, model: "deepseek-v4.1-flash", now: NOW }), /not a known free/i)
  const other = await baselined("modelRoles:\n  sub-small: openai-codex/gpt-6-luna\n")
  assert.throws(() => W.useModel({ ...other, model: "muse-ember-1.1-free", now: NOW }), /opencode-go/)
})

test("use re-reads the config just before writing, so an edit made after the first read survives", async () => {
  const s = await baselined()
  let edited = false
  W.useModel({
    ...s, model: "muse-ember-1.1-free", now: NOW,
    beforeWrite: () => {
      if (edited) return
      edited = true
      writeFileSync(s.configPath, readFileSync(s.configPath, "utf8") + "extra:\n  added: true\n")
    },
  })
  const out = readFileSync(s.configPath, "utf8")
  assert.ok(out.endsWith("extra:\n  added: true\n"))
  assert.match(out, /sub-small: opencode-go\/muse-ember-1.1-free/)
})

test("the CLI exits non-zero on a refused use and prints a usage error for unknown commands", async () => {
  const s = await baselined()
  const env = { ...process.env, OMP_FREE_MODELS_STATE_DIR: s.stateDir, OMP_FREE_MODELS_CONFIG: s.configPath }
  const bad = spawnSync(process.execPath, [join(dir, "cli.mjs"), "use", "iceman-contributor-free"], { env, encoding: "utf8" })
  assert.notEqual(bad.status, 0)
  assert.equal(readFileSync(s.configPath, "utf8"), CONFIG)
  assert.notEqual(spawnSync(process.execPath, [join(dir, "cli.mjs"), "nonsense"], { env, encoding: "utf8" }).status, 0)
})

// ---- notice ------------------------------------------------------------------------------------------------
test("noticeFor: a new no-training model gives one line with the switch command; trains and unknown are silent; seen news is not repeated", async () => {
  const s = setup()
  await run(s, fakeFetch())
  const models = [...BASE, model("muse-ember-1.1-free", "Muse Ember 1.1", 0, goTraining(false)), model("odd-free", "Odd Free", 0), model("train2-contributor", "T2", 0, goTraining(true))]
  await run(s, fakeFetch({ models }), NOW + HOUR)
  const st = W.loadState(s.stateDir)
  const line = W.noticeFor(st, { seq: 0 }, "CLI")
  assert.match(line, /muse-ember-1\.1-free/)
  assert.match(line, /CLI use opencode-go\/muse-ember-1\.1-free/)
  assert.doesNotMatch(line, /odd-free|train2/)
  assert.ok(!line.includes("\n"))
  assert.equal(W.noticeFor(st, { seq: st.newsSeq }, "CLI"), null)
})

test("noticeFor: a gone current model is reported first", async () => {
  const s = setup()
  await run(s, fakeFetch())
  await run(s, fakeFetch({ models: BASE.filter((m) => m.id !== "subq-savant-1.4-free") }), NOW + HOUR)
  assert.match(W.noticeFor(W.loadState(s.stateDir), { seq: 0 }, "CLI"), /subq-savant-1\.4-free.*gone/i)
})

// ---- extension ------------------------------------------------------------------------------------------------
const SLOW = join(tmp(), "slow-check.mjs")
writeFileSync(SLOW, 'await new Promise((r) => setTimeout(r, 1500)); process.exit(0)\n')
const FAST_MARK = join(tmp(), "fast-check.mjs")
writeFileSync(FAST_MARK, 'import { appendFileSync } from "node:fs"; appendFileSync(process.argv[2], "x"); process.exit(0)\n')

const fakePi = () => {
  const handlers = {}
  return { handlers, on: (e, h) => (handlers[e] = h) }
}
const ctxOf = (kind = "main") => {
  const notes = []
  return { notes, agent: { kind }, hasUI: true, ui: { notify: (m, t) => notes.push([m, t]) } }
}
const start = async (ext, ctx) => {
  const pi = fakePi()
  ext(pi)
  await pi.handlers.session_start?.({}, ctx)
}
const seedState = (stateDir, over) => {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({ version: 1, checkedAt: NOW, nextTryAfter: null, lastFailure: null, models: {}, news: [], newsSeq: 0, current: null, ...over }))
}
const waitFor = async (cond, ms = 4000) => {
  const t = Date.now()
  while (!cond() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 25))
  return cond()
}

test("extension: fresh state shows nothing and starts no check", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - HOUR })
  const mark = join(tmp(), "mark")
  const ctx = ctxOf()
  await start(makeExtension({ stateDir, now: () => NOW, command: [process.execPath, FAST_MARK, mark] }), ctx)
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(existsSync(mark), false)
  assert.deepEqual(ctx.notes, [])
})

test("extension: old state starts one check in the background", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR })
  const mark = join(tmp(), "mark")
  await start(makeExtension({ stateDir, now: () => NOW, command: [process.execPath, FAST_MARK, mark] }), ctxOf())
  assert.equal(await waitFor(() => existsSync(mark)), true)
  assert.equal(readFileSync(mark, "utf8"), "x")
})

test("extension: no state at all starts a check", async () => {
  const stateDir = join(tmp(), "state")
  const mark = join(tmp(), "mark")
  await start(makeExtension({ stateDir, now: () => NOW, command: [process.execPath, FAST_MARK, mark] }), ctxOf())
  assert.equal(await waitFor(() => existsSync(mark)), true)
})

test("extension: startup does not wait for a deliberately slow check", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR })
  const t = Date.now()
  await start(makeExtension({ stateDir, now: () => NOW, command: [process.execPath, SLOW] }), ctxOf())
  assert.ok(Date.now() - t < 500, `session_start took ${Date.now() - t} ms while the check takes 1500 ms`)
})

test("extension: a recent failure is respected; a failed check does not break startup", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR, nextTryAfter: NOW + 10 * 60 * 1000 })
  const mark = join(tmp(), "mark")
  await start(makeExtension({ stateDir, now: () => NOW, command: [process.execPath, FAST_MARK, mark] }), ctxOf())
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(existsSync(mark), false)
  const ctx = ctxOf()
  await start(makeExtension({ stateDir, now: () => NOW + HOUR, command: ["/nonexistent/binary"] }), ctx)
  assert.deepEqual(ctx.notes, [], "a spawn error is silent")
})

test("extension: subagents do nothing, even with news and old state", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR, newsSeq: 1, news: [{ seq: 1, kind: "new", id: "m", terms: "no-training" }] })
  const mark = join(tmp(), "mark")
  const ctx = ctxOf("sub")
  await start(makeExtension({ stateDir, now: () => NOW, command: [process.execPath, FAST_MARK, mark] }), ctx)
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(existsSync(mark), false)
  assert.deepEqual(ctx.notes, [])
})

test("extension: unseen news is shown once at start, from saved state only", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { newsSeq: 1, news: [{ seq: 1, kind: "new", id: "muse-ember-1.1-free", terms: "no-training" }] })
  const ctx = ctxOf()
  await start(makeExtension({ stateDir, now: () => NOW, command: ["/nonexistent"] }), ctx)
  assert.equal(ctx.notes.length, 1)
  assert.match(ctx.notes[0][0], /muse-ember-1\.1-free/)
  const again = ctxOf()
  await start(makeExtension({ stateDir, now: () => NOW, command: ["/nonexistent"] }), again)
  assert.deepEqual(again.notes, [], "already seen")
})

test("extension: news found by a check that finishes during the session is shown when it exits", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR })
  const writer = join(tmp(), "writer.mjs")
  writeFileSync(writer, `import { writeFileSync } from "node:fs"; import { join } from "node:path"
writeFileSync(join(process.argv[2], "state.json"), JSON.stringify({ version: 1, checkedAt: ${NOW}, models: {}, current: null, newsSeq: 1, news: [{ seq: 1, kind: "new", id: "late-free", terms: "no-training" }] }))\n`)
  const ctx = ctxOf()
  await start(makeExtension({ stateDir, now: () => NOW, command: [process.execPath, writer, stateDir] }), ctx)
  assert.equal(await waitFor(() => ctx.notes.length > 0), true)
  assert.match(ctx.notes[0][0], /late-free/)
})

test("extension: any error reading state is silent", async () => {
  const stateDir = join(tmp(), "state")
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, "state.json"), "{ not json")
  const ctx = ctxOf()
  await start(makeExtension({ stateDir, now: () => NOW, command: ["/nonexistent"] }), ctx)
  assert.deepEqual(ctx.notes, [])
})

// ---- hostile text and later review fixes -----------------------------------------------------------------------------
const HOSTILE_IDS = [
  "m\x1b]0;pwned\x07$(touch /tmp/x)", "m$(touch /tmp/x)-free", "x\n  default: evil/model", "a$&b", "a`b`", "../x", " lead", "-lead", "", "a".repeat(200),
]
const withEfforts = (m, effort) => ({ ...m, capabilities: { reasoning: { supported: true, effort } } })

test("hostile ids in the fetched list are dropped and the good models are kept", async () => {
  for (const bad of HOSTILE_IDS) {
    const s = setup()
    const r = await run(s, fakeFetch({ models: [...BASE, model(bad, "Bad Free", 0, goTraining(false))] }))
    assert.equal(r.ok, true, JSON.stringify(bad))
    assert.deepEqual(Object.keys(state(s).models).sort(), ["beam-contributor", "iceman-contributor-free", "subq-savant-1.4-free"], JSON.stringify(bad))
  }
})

test("a hostile new model never reaches the notice, even next to a good one", async () => {
  const s = setup()
  await run(s, fakeFetch())
  const models = [...BASE, model("good-free", "Good Free", 0, goTraining(false)), model("m\x1b]0;x\x07$(touch /tmp/x)", "Bad", 0, goTraining(false))]
  await run(s, fakeFetch({ models, html: docs({ ...DOCS_ITEMS, "Good Free": "No data training.", Bad: "No data training." }) }), NOW + HOUR)
  const line = W.noticeFor(W.loadState(s.stateDir), { seq: 0 }, "CLI")
  assert.match(line, /good-free/)
  assert.doesNotMatch(line, /[\x00-\x1f\x7f]|\$\(/)
})

test("when every id is invalid the check fails and the last good state is kept", async () => {
  const s = setup()
  await run(s, fakeFetch())
  const before = state(s).models
  const r = await run(s, fakeFetch({ models: [model("a$&b", "A", 0), model("x\ny", "B", 0)] }), NOW + HOUR)
  assert.equal(r.ok, false)
  assert.deepEqual(state(s).models, before)
})

test("control characters in a fetch error are stripped from the saved failure", async () => {
  const s = setup()
  await run(s, fakeFetch({ fail: "bad\x1b[31m red\x07 text\nnext" }))
  assert.doesNotMatch(state(s).lastFailure.message, /[\x00-\x1f\x7f-\x9f]/)
})

test("a hostile saved state is sanitized on load, and use refuses its ids with the config untouched", async () => {
  const s = setup()
  mkdirSync(s.stateDir, { recursive: true })
  const bad = "x\n  default: evil/model"
  writeFileSync(join(s.stateDir, "state.json"), JSON.stringify({
    version: 1, checkedAt: NOW, newsSeq: 2, current: { id: "c\x1b[2J", status: "gone\x07" },
    models: { [bad]: { name: "n", terms: "no-training" }, "ok-free": { name: "ok\x1b[31m", terms: "no-training" }, "sneaky-free": { name: "s", terms: "no-training$(x)" } },
    news: [{ seq: 1, kind: "new", id: bad, terms: "no-training" }, { seq: 2, kind: "new", id: "ok-free", terms: "no-training" }],
    lastFailure: { at: NOW, message: "e\x1b]0;t\x07" },
  }))
  const st = W.loadState(s.stateDir)
  assert.deepEqual(Object.keys(st.models), ["ok-free", "sneaky-free"])
  assert.equal(st.models["sneaky-free"].terms, "unknown", "a terms value outside the three known ones is unknown")
  assert.equal(st.current, null)
  assert.deepEqual(st.news.map((n) => n.id), ["ok-free"])
  assert.doesNotMatch(st.lastFailure.message, /[\x00-\x1f\x7f-\x9f]/)
  for (const id of [bad, "m$(touch /tmp/x)", "a$&b"]) {
    assert.throws(() => W.useModel({ ...s, model: id, now: NOW, allowTrains: true, allowUnknown: true }), /invalid|not a known/i)
    assert.equal(readFileSync(s.configPath, "utf8"), CONFIG)
  }
})

test("rewriteConfig itself refuses an id that is not safe, so nothing is written for it", () => {
  for (const id of HOSTILE_IDS) assert.throws(() => W.rewriteConfig(CONFIG, id, []), /invalid/i, JSON.stringify(id))
})

test("use keeps a :level suffix when the new model supports the level, and drops it with a note when it does not", async () => {
  const cfg = CONFIG.replace("  sub-small: opencode-go/subq-savant-1.4-free", "  sub-small: opencode-go/subq-savant-1.4-free:high")
  const mk = async (effort) => {
    const s = setup(cfg)
    await run(s, fakeFetch({ models: [...BASE, withEfforts(model("muse-ember-1.1-free", "Muse Ember 1.1", 0, goTraining(false)), effort)] }))
    return s
  }
  const keep = await mk(["low", "high"])
  const r1 = W.useModel({ ...keep, model: "muse-ember-1.1-free", now: NOW })
  assert.match(readFileSync(keep.configPath, "utf8"), /^  sub-small: opencode-go\/muse-ember-1\.1-free:high$/m)
  assert.deepEqual(r1.notes, [])
  const drop = await mk(["low", "max"])
  const r2 = W.useModel({ ...drop, model: "muse-ember-1.1-free", now: NOW })
  assert.match(readFileSync(drop.configPath, "utf8"), /^  sub-small: opencode-go\/muse-ember-1\.1-free$/m)
  assert.ok(r2.notes.some((n) => /:high/.test(n) && /dropped/i.test(n)), r2.notes.join("|"))
})

test("extension: news stays unseen when notify is missing or throws, and is marked seen once it was shown", async () => {
  const news = { newsSeq: 1, news: [{ seq: 1, kind: "new", id: "muse-ember-1.1-free", terms: "no-training" }] }
  for (const ui of [undefined, { notify: () => { throw new Error("no ui") } }]) {
    const stateDir = join(tmp(), "state")
    seedState(stateDir, news)
    await start(makeExtension({ stateDir, now: () => NOW, command: ["/nonexistent"] }), { agent: { kind: "main" }, ui })
    assert.equal(W.loadSeen(stateDir).seq, 0)
    const ctx = ctxOf()
    await start(makeExtension({ stateDir, now: () => NOW, command: ["/nonexistent"] }), ctx)
    assert.equal(ctx.notes.length, 1, "shown on the next start")
    assert.equal(W.loadSeen(stateDir).seq, 1)
  }
})
