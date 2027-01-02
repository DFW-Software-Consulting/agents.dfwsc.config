// Free-model watch: classification, diff against saved state, failure handling, the lock, `use`, and the
// session-start extension. Everything runs on fixtures and temp dirs; nothing touches the network or the live config.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { spawnEvent } from "./spawn-event.mjs"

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
// CONFIG with no opencode-go sub-small anywhere (the preset p2 holding it would now trigger the switch too).
const NO_OCG = CONFIG.replaceAll("sub-small: opencode-go/subq-savant-1.4-free", "sub-small: openai-codex/gpt-6-luna")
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
test("a lock path that becomes unreadable after repeated recovery attempts skips without fetching or changing state", async () => {
  const s = setup()
  seedState(s.stateDir, { models: { "old-free": FREE("no-training") } })
  const before = readFileSync(join(s.stateDir, "state.json"), "utf8")
  mkdirSync(join(s.stateDir, "check.lock"))
  let fetches = 0
  const result = await run(s, async () => { fetches++; return fakeFetch()(W.MODELS_URL) })
  assert.deepEqual(result, { ok: true, skipped: "locked", lockNonce: undefined })
  assert.equal(fetches, 0)
  assert.equal(readFileSync(join(s.stateDir, "state.json"), "utf8"), before)
})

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
// The check runs in-process (a packaged omp has no separate node, so a spawned child would be omp itself).
const fakePi = () => {
  const handlers = {}
  return { handlers, on: (e, h) => (handlers[e] = h) }
}
const ctxOf = (kind = "main") => {
  const notes = []
  return { notes, agent: { kind }, hasUI: true, ui: { notify: (m, t) => notes.push([m, t]) } }
}
const makeTestExtension = (deps = {}) => {
  if (deps.configPath) return makeExtension(deps)
  const configPath = join(tmp(), "config.yml")
  writeFileSync(configPath, "# isolated test config\n")
  return makeExtension({ ...deps, configPath })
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
const counter = () => {
  const c = { n: 0, check: async () => void c.n++ }
  return c
}
const idle = () => new Promise((r) => setTimeout(r, 150))

test("extension: with no check injected it runs the real check in this process, with no child process (the real-omp cause)", async () => {
  // Found with a real `omp -p -e`: process.execPath is omp itself, so the old child never ran the script.
  const s = setup()
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, fetchImpl: fakeFetch() }), ctx)
  assert.equal(await waitFor(() => existsSync(join(s.stateDir, "state.json"))), true, "state.json appears after session start")
  assert.equal(state(s).checkedAt, NOW)
  assert.equal(Object.keys(state(s).models).length, 3)
})

test("extension: a failed real check is recorded in the state and nothing is shown", async () => {
  const s = setup()
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, fetchImpl: fakeFetch({ fail: "offline" }) }), ctx)
  assert.equal(await waitFor(() => existsSync(join(s.stateDir, "state.json"))), true)
  assert.equal(state(s).lastFailure.message, "offline")
  assert.deepEqual(ctx.notes, [])
})

test("extension: a check that crashes is recorded for status, silent in the session, and startup survives", async () => {
  const stateDir = join(tmp(), "state")
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir, now: () => NOW, check: async () => { throw new Error("kaput\x1b[31m") } }), ctx)
  assert.equal(await waitFor(() => W.loadError(stateDir) !== null), true)
  assert.equal(W.loadError(stateDir).where, "check")
  assert.doesNotMatch(W.loadError(stateDir).message, /[\x00-\x1f]/)
  assert.deepEqual(ctx.notes, [])
  const env = { ...process.env, OMP_FREE_MODELS_STATE_DIR: stateDir }
  const out = spawnSync(process.execPath, [join(dir, "cli.mjs"), "status"], { env, encoding: "utf8" })
  assert.match(out.stdout, /extension error: .*check: kaput/)
})

test("extension: a throwing state reader is recorded as a session_start error and does not throw", async () => {
  const stateDir = join(tmp(), "state")
  const ctx = { agent: { kind: "main" }, get ui() { throw new Error("ui exploded") } }
  await start(makeTestExtension({ stateDir, now: () => NOW, check: async () => {} }), ctx)
  assert.equal(W.loadError(stateDir)?.where, "session_start")
})

test("extension: fresh state shows nothing and starts no check", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - HOUR })
  const c = counter()
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir, now: () => NOW, check: c.check }), ctx)
  await idle()
  assert.equal(c.n, 0)
  assert.deepEqual(ctx.notes, [])
})

test("extension: old state, or no state at all, starts one check in the background", async () => {
  for (const seed of [true, false]) {
    const stateDir = join(tmp(), "state")
    if (seed) seedState(stateDir, { checkedAt: NOW - 7 * HOUR })
    const c = counter()
    await start(makeTestExtension({ stateDir, now: () => NOW, check: c.check }), ctxOf())
    assert.equal(await waitFor(() => c.n === 1), true)
    await idle()
    assert.equal(c.n, 1)
  }
})

test("extension: startup does not wait for a deliberately slow check", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR })
  let finished = false
  const slow = async () => {
    await new Promise((r) => setTimeout(r, 1500))
    finished = true
  }
  const t = Date.now()
  await start(makeTestExtension({ stateDir, now: () => NOW, check: slow }), ctxOf())
  assert.ok(Date.now() - t < 300, `session_start took ${Date.now() - t} ms while the check takes 1500 ms`)
  assert.equal(finished, false)
})

test("extension: a recent failure is respected", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR, nextTryAfter: NOW + 10 * 60 * 1000 })
  const c = counter()
  await start(makeTestExtension({ stateDir, now: () => NOW, check: c.check }), ctxOf())
  await idle()
  assert.equal(c.n, 0)
})

test("extension: subagents do nothing, even with news and old state", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR, newsSeq: 1, news: [{ seq: 1, kind: "new", id: "muse-ember-1.1-free", terms: "no-training" }] })
  const c = counter()
  const ctx = ctxOf("sub")
  await start(makeTestExtension({ stateDir, now: () => NOW, check: c.check }), ctx)
  await idle()
  assert.equal(c.n, 0)
  assert.deepEqual(ctx.notes, [])
})

test("extension: unseen news is shown once at start, from saved state only", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { newsSeq: 1, news: [{ seq: 1, kind: "new", id: "muse-ember-1.1-free", terms: "no-training" }] })
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir, now: () => NOW, check: async () => {} }), ctx)
  assert.equal(ctx.notes.length, 1)
  assert.match(ctx.notes[0][0], /muse-ember-1\.1-free/)
  const again = ctxOf()
  await start(makeTestExtension({ stateDir, now: () => NOW, check: async () => {} }), again)
  assert.deepEqual(again.notes, [], "already seen")
})

test("extension: news found by a check that finishes during the session is shown then", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR })
  const late = async () => seedState(stateDir, { checkedAt: NOW, newsSeq: 1, news: [{ seq: 1, kind: "new", id: "late-free", terms: "no-training" }] })
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir, now: () => NOW, check: late }), ctx)
  assert.equal(await waitFor(() => ctx.notes.length > 0), true)
  assert.match(ctx.notes[0][0], /late-free/)
})

test("extension: a corrupt state file is silent", async () => {
  const stateDir = join(tmp(), "state")
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, "state.json"), "{ not json")
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir, now: () => NOW, check: async () => {} }), ctx)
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
    await start(makeTestExtension({ stateDir, now: () => NOW, check: async () => {} }), { agent: { kind: "main" }, ui })
    assert.equal(W.loadSeen(stateDir).seq, 0)
    const ctx = ctxOf()
    await start(makeTestExtension({ stateDir, now: () => NOW, check: async () => {} }), ctx)
    assert.equal(ctx.notes.length, 1, "shown on the next start")
    assert.equal(W.loadSeen(stateDir).seq, 1)
  }
})

test("extension: in print mode (hasUI false) the check runs but the news stays unseen for an interactive session", async () => {
  const stateDir = join(tmp(), "state")
  seedState(stateDir, { checkedAt: NOW - 7 * HOUR, newsSeq: 1, news: [{ seq: 1, kind: "new", id: "muse-ember-1.1-free", terms: "no-training" }] })
  const c = counter()
  const ctx = { ...ctxOf(), hasUI: false }
  await start(makeTestExtension({ stateDir, now: () => NOW, check: c.check }), ctx)
  assert.equal(await waitFor(() => c.n === 1), true)
  assert.deepEqual(ctx.notes, [])
  assert.equal(W.loadSeen(stateDir).seq, 0)
})

// ---- automatic switch of sub-small ------------------------------------------------------------------------
const FREE = (terms, efforts = []) => ({ name: "n", terms, efforts })
// The role model has been missing from two successful checks (the switch needs that); tests of the old one-check behaviour were updated to seed it.
const seedFree = (stateDir, models) => seedState(stateDir, {
  models: Object.fromEntries(Object.entries(models).map(([id, model]) => [id, {
    ...model, tools: model.tools ?? true, deprecated: model.deprecated ?? false,
  }])),
  missing: { "subq-savant-1.4-free": 2 },
})
const autoSetup = (models, config = CONFIG) => {
  const s = setup(config)
  seedFree(s.stateDir, models)
  return s
}
const GONE_CASE = { "zeta-free": FREE("no-training"), "muse-ember-1.1-free": FREE("no-training"), "trainer-free": FREE("trains"), "mystery-free": FREE("unknown") }

test("autoSwitch: the current model gone from the free list -> sub-small moves to the first no-training free model, chain carried, backup made", () => {
  const s = autoSetup(GONE_CASE)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.deepEqual([r.from, r.to], ["subq-savant-1.4-free", "muse-ember-1.1-free"])
  const out = readFileSync(s.configPath, "utf8")
  assert.ok(out.includes("  sub-small: opencode-go/muse-ember-1.1-free"))
  assert.ok(out.includes("  default: anthropic/claude-opus-5-5:high"), "default untouched")
  assert.ok(out.includes("    opencode-go/muse-ember-1.1-free: [ opencode-go/deepseek-v4.1-flash ]"), "chain carried over")
  assert.equal(readFileSync(r.backup, "utf8"), CONFIG)
})

test("autoSwitch: the current model still free -> no write, no backup", () => {
  const s = autoSetup({ ...GONE_CASE, "subq-savant-1.4-free": FREE("no-training") })
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, undefined)
  assert.equal(readFileSync(s.configPath, "utf8"), CONFIG)
  assert.equal(existsSync(join(s.stateDir, "backups")), false)
})

test("autoSwitch: no usable free model -> no write and a reason for the warning", () => {
  const s = autoSetup({ "trainer-free": FREE("trains"), "mystery-free": FREE("unknown") })
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, undefined)
  assert.match(r.reason, /no/i)
  assert.equal(readFileSync(s.configPath, "utf8"), CONFIG)
})

test("autoSwitch: freeModelWatch.autoSwitch false -> no write", () => {
  const cfg = CONFIG + "freeModelWatch:\n  autoSwitch: false\n"
  const s = autoSetup(GONE_CASE, cfg)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, undefined)
  assert.equal(readFileSync(s.configPath, "utf8"), cfg)
})

test("autoSwitch: never picks a paid, trains, unknown or non-opencode-go model, even if the saved list holds a bad id", () => {
  const s = autoSetup({ "deepseek-v4.1-flash": FREE("trains"), "x/../evil": FREE("no-training"), "mystery-free": FREE("unknown") })
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, undefined)
  assert.equal(readFileSync(s.configPath, "utf8"), CONFIG)
  const s2 = autoSetup(GONE_CASE, NO_OCG)
  assert.equal(W.autoSwitch({ ...s2, now: NOW }).to, undefined, "a non-opencode-go sub-small is not touched")
})

test("autoSwitch: never picks a non-tool or deprecated no-training model", () => {
  const s = setup()
  seedState(s.stateDir, {
    checkedAt: NOW,
    models: {
      "bad-tools-free": { ...FREE("no-training"), tools: false, deprecated: false },
      "old-free": { ...FREE("no-training"), tools: true, deprecated: true },
    },
    missing: { "subq-savant-1.4-free": 2 },
  })
  const before = readFileSync(s.configPath, "utf8")
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, undefined)
  assert.match(r.reason, /no no-training/i)
  assert.equal(readFileSync(s.configPath, "utf8"), before)
})

test("autoSwitch: no successful check yet (empty or failed state) -> nothing happens", () => {
  const s = setup()
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined)
  seedState(s.stateDir, { checkedAt: null, models: {} })
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined)
  assert.equal(readFileSync(s.configPath, "utf8"), CONFIG)
})

test("autoSwitch: a second session after the first finds the new model already free and writes nothing more", () => {
  const s = autoSetup(GONE_CASE)
  assert.ok(W.autoSwitch({ ...s, now: NOW }).to)
  const after = readFileSync(s.configPath, "utf8")
  assert.equal(W.autoSwitch({ ...s, now: NOW + 1 }).to, undefined)
  assert.equal(readFileSync(s.configPath, "utf8"), after)
})

test("extension: at session start the switch is made from saved state and the user is told from -> to", async () => {
  const s = autoSetup(GONE_CASE)
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, check: async () => {} }), ctx)
  assert.ok(readFileSync(s.configPath, "utf8").includes("  sub-small: opencode-go/muse-ember-1.1-free"))
  assert.ok(ctx.notes.some(([m]) => /subq-savant-1\.4-free/.test(m) && /muse-ember-1\.1-free/.test(m)), JSON.stringify(ctx.notes))
})

test("extension: after a background check finds the model gone, the switch is made then", async () => {
  const s = setup()
  seedState(s.stateDir, { checkedAt: NOW - 7 * HOUR, models: { "subq-savant-1.4-free": { ...FREE("no-training"), tools: true, deprecated: false } }, missing: { "subq-savant-1.4-free": 1 } })
  const ctx = ctxOf()
  const models = [
    model("muse-ember-1.1-free", "Muse Ember 1.1", 0, {
      ...goTraining(false), capabilities: { tools: { supported: true } },
    }),
    model("deepseek-v4.1-flash", "DS", 0.15),
  ]
  await start(makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, fetchImpl: fakeFetch({ models }) }), ctx)
  assert.ok(await waitFor(() => readFileSync(s.configPath, "utf8").includes("sub-small: opencode-go/muse-ember-1.1-free")))
})

test("extension: with autoSwitch off the extension still only warns", async () => {
  const cfg = CONFIG + "freeModelWatch:\n  autoSwitch: false\n"
  const s = autoSetup(GONE_CASE, cfg)
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, check: async () => {} }), ctx)
  assert.equal(readFileSync(s.configPath, "utf8"), cfg)
})

// ---- automatic switch of default ------------------------------------------------------------------------
const DEFAULT_FREE = CONFIG.replace("  default: anthropic/claude-opus-5-5:high", "  default: opencode-go/subq-savant-1.4-free:high")
const HIGH_CASE = { ...GONE_CASE, "muse-ember-1.1-free": FREE("no-training", ["high"]) }

test("autoSwitch default: a free default that is gone moves to a no-training free model and keeps its :high suffix", () => {
  const s = autoSetup(HIGH_CASE, DEFAULT_FREE.replace("  sub-small: opencode-go/subq-savant-1.4-free", "  sub-small: openai-codex/gpt-6-luna"))
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, "muse-ember-1.1-free")
  const out = readFileSync(s.configPath, "utf8")
  assert.ok(out.includes("  default: opencode-go/muse-ember-1.1-free:high"), out)
  assert.ok(out.includes("  sub-small: openai-codex/gpt-6-luna"), "a non-opencode-go sub-small is untouched")
})

test("autoSwitch default: an anthropic default is never touched, even with sub-small switching", () => {
  const s = autoSetup(HIGH_CASE)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, "muse-ember-1.1-free")
  assert.ok(readFileSync(s.configPath, "utf8").includes("  default: anthropic/claude-opus-5-5:high"))
  const s2 = autoSetup(HIGH_CASE, NO_OCG)
  assert.equal(W.autoSwitch({ ...s2, now: NOW }).to, undefined)
  assert.equal(readFileSync(s2.configPath, "utf8"), NO_OCG)
})

test("autoSwitch default: default and sub-small on the same gone model both move in one write, one backup", () => {
  const s = autoSetup(HIGH_CASE, DEFAULT_FREE)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, "muse-ember-1.1-free")
  const out = readFileSync(s.configPath, "utf8")
  assert.ok(out.includes("  default: opencode-go/muse-ember-1.1-free:high"), out)
  assert.ok(out.includes("  sub-small: opencode-go/muse-ember-1.1-free\n"), out)
  assert.equal(readdirSync(join(s.stateDir, "backups")).length, 1)
  assert.equal(readFileSync(r.backup, "utf8"), DEFAULT_FREE)
})

test("autoSwitch default: a default that is still free causes no write", () => {
  const s = autoSetup({ ...HIGH_CASE, "subq-savant-1.4-free": FREE("no-training") }, DEFAULT_FREE)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, undefined)
  assert.equal(readFileSync(s.configPath, "utf8"), DEFAULT_FREE)
  assert.equal(existsSync(join(s.stateDir, "backups")), false)
})

// ---- auto-switch: only models known to have been free, two checks, presets, one writer -----------------------
const GONE2 = { missing: { "old-free": 2 } }
const seedGone = (stateDir, models, over = GONE2) => seedState(stateDir, {
  models: Object.fromEntries(Object.entries(models).map(([id, model]) => [id, {
    ...model, tools: model.tools ?? true, deprecated: model.deprecated ?? false,
  }])),
  ...over,
})
const ROLES_CONFIG = `# top
modelRoles:
  default: anthropic/x:high
  sub-small: opencode-go/old-free # keep me
  sub-work: openai-codex/a
  sub-code: opencode-go/old-free
modelPresets:
  p1:
    modelRoles:
      default: opencode-go/old-free:high
      sub-small: opencode-go/other-paid
      sub-work: opencode-go/old-free
  p2:
    modelRoles:
      sub-small: openai-codex/b
retry:
  fallbackChains:
    opencode-go/old-free: [ opencode-go/deepseek-v4.1-flash ]
`
const NEWFREE = { "zeta-free": FREE("no-training", ["high"]) }

test("autoSwitch evidence: a paid default or sub-small is never moved, even if missing from the free list for many checks", () => {
  for (const [id, role] of [["glm-5.1", "default"], ["deepseek-v4.1-flash", "sub-small"]]) {
    const cfg = `modelRoles:\n  ${role}: opencode-go/${id}${role === "default" ? ":high" : ""}\n`
    const s = setup(cfg)
    seedGone(s.stateDir, NEWFREE, { missing: { [id]: 5 } })
    const r = W.autoSwitch({ ...s, now: NOW })
    assert.equal(r.to, undefined, id)
    assert.equal(readFileSync(s.configPath, "utf8"), cfg)
    assert.equal(existsSync(join(s.stateDir, "backups")), false)
  }
})

test("autoSwitch evidence: a -free id, or an id the state recorded as free earlier, is moved once missing twice", () => {
  const cfg = "modelRoles:\n  default: opencode-go/glm-5.1:high\n"
  const s = setup(cfg)
  seedGone(s.stateDir, NEWFREE, { everFree: ["glm-5.1"], missing: { "glm-5.1": 2 } })
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, "zeta-free")
  assert.equal(readFileSync(s.configPath, "utf8"), "modelRoles:\n  default: opencode-go/zeta-free:high\n")
})

test("autoSwitch presets: sub-small and default on the gone model move top level and in presets in one write; every other line is byte-identical", () => {
  const s = setup(ROLES_CONFIG)
  seedGone(s.stateDir, NEWFREE)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, "zeta-free")
  const expected = ROLES_CONFIG.replace("  sub-small: opencode-go/old-free # keep me", "  sub-small: opencode-go/zeta-free # keep me")
    .replace("      default: opencode-go/old-free:high", "      default: opencode-go/zeta-free:high")
    .replace("    opencode-go/old-free: [ opencode-go/deepseek-v4.1-flash ]", "    opencode-go/old-free: [ opencode-go/deepseek-v4.1-flash ]\n    opencode-go/zeta-free: [ opencode-go/deepseek-v4.1-flash ]")
  assert.equal(readFileSync(s.configPath, "utf8"), expected)
  assert.deepEqual(r.presets, ["p1"])
  assert.equal(readdirSync(join(s.stateDir, "backups")).length, 1)
})

test("autoSwitch presets: a preset holding the gone model triggers the switch even when the top level does not", () => {
  const cfg = ROLES_CONFIG.replace("  sub-small: opencode-go/old-free # keep me", "  sub-small: openai-codex/c")
  const s = setup(cfg)
  seedGone(s.stateDir, NEWFREE)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.equal(r.to, "zeta-free")
  assert.deepEqual(r.presets, ["p1"])
  assert.ok(readFileSync(s.configPath, "utf8").includes("      default: opencode-go/zeta-free:high"))
  assert.ok(readFileSync(s.configPath, "utf8").includes("  sub-small: openai-codex/c"))
})

const listWithout = (...ids) => ["a-free", "zeta-free"].filter((i) => !ids.includes(i)).map((i) =>
  model(i, i === "zeta-free" ? "Zeta" : "A", 0, {
    ...goTraining(false), capabilities: { tools: { supported: true } },
  }))
const ZDOCS = docs({ Zeta: DOCS_ITEMS["SubQ Savant 1.4 Free"], A: DOCS_ITEMS["SubQ Savant 1.4 Free"] })
const CFG_A = "modelRoles:\n  sub-small: opencode-go/a-free\n"

test("autoSwitch hysteresis: one missing check does nothing, the second moves it, reappearance clears the count, a failed check neither counts nor resets", async () => {
  const s = setup(CFG_A)
  await run(s, fakeFetch({ models: listWithout(), html: ZDOCS }), NOW)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined)
  await run(s, fakeFetch({ models: listWithout("a-free"), html: ZDOCS }), NOW + HOUR * 7)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined, "one missing check")
  assert.equal(readFileSync(s.configPath, "utf8"), CFG_A)
  await run(s, fakeFetch({ fail: "down" }), NOW + HOUR * 14)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined, "a failed check does not count as the second")
  await run(s, fakeFetch({ models: listWithout(), html: ZDOCS }), NOW + HOUR * 21)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined)
  await run(s, fakeFetch({ models: listWithout("a-free"), html: ZDOCS }), NOW + HOUR * 28)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined, "reappearing cleared the count: only one missing check again")
  await run(s, fakeFetch({ models: listWithout("a-free"), html: ZDOCS }), NOW + HOUR * 35)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.deepEqual([r.from, r.to], ["a-free", "zeta-free"])
})

test("autoSwitch hysteresis: an empty or unparsable list is a failure and does not count", async () => {
  const s = setup(CFG_A)
  await run(s, fakeFetch({ models: listWithout(), html: ZDOCS }), NOW)
  await run(s, fakeFetch({ models: [], html: ZDOCS }), NOW + HOUR * 7)
  await run(s, fakeFetch({ models: listWithout("a-free"), html: ZDOCS }), NOW + HOUR * 14)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined)
})

test("state: an old state file without the new fields loads, and a -free role on it still needs two checks", () => {
  const s = setup(CFG_A)
  seedState(s.stateDir, { models: { "zeta-free": FREE("no-training") } })
  const st = W.loadState(s.stateDir)
  assert.deepEqual([st.everFree, st.missing], [[], {}])
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined)
})

const SW = join(dir, "watch.mjs")
const spawnSwitch = (s) => spawnSync(process.execPath, ["-e", `const W = await import(${JSON.stringify(SW)}); process.stdout.write(JSON.stringify(W.autoSwitch({ stateDir: ${JSON.stringify(s.stateDir)}, configPath: ${JSON.stringify(s.configPath)}, now: ${NOW} })))`, "--input-type=module"], { encoding: "utf8" })

test("autoSwitch lock: parallel processes give one switch, one backup", async () => {
  const s = setup(ROLES_CONFIG)
  seedGone(s.stateDir, NEWFREE)
  const { spawn } = await import("node:child_process")
  const outs = await Promise.all(Array.from({ length: 8 }, () => new Promise((res) => {
    let out = ""
    const c = spawn(process.execPath, ["--input-type=module", "-e", `const W = await import(${JSON.stringify(SW)}); process.stdout.write(JSON.stringify(W.autoSwitch({ stateDir: ${JSON.stringify(s.stateDir)}, configPath: ${JSON.stringify(s.configPath)}, now: ${NOW} })))`])
    c.stdout.on("data", (d) => (out += d))
    c.on("close", () => res(JSON.parse(out)))
  })))
  assert.equal(outs.filter((o) => o.to).length, 1, JSON.stringify(outs))
  assert.equal(readdirSync(join(s.stateDir, "backups")).length, 1)
})

test("autoSwitch lock: a stale lock (dead owner) is recovered; a fresh lock held by a live process means skip quietly", () => {
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout
  const s = setup(ROLES_CONFIG)
  seedGone(s.stateDir, NEWFREE)
  writeFileSync(join(s.stateDir, "switch.lock"), JSON.stringify({ pid: Number(dead), at: NOW, nonce: "x" }))
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, "zeta-free")
  assert.equal(existsSync(join(s.stateDir, "switch.lock")), false, "released")
  const s2 = setup(ROLES_CONFIG)
  seedGone(s2.stateDir, NEWFREE)
  writeFileSync(join(s2.stateDir, "switch.lock"), JSON.stringify({ pid: process.pid, at: NOW, nonce: "y" }))
  const r = W.autoSwitch({ ...s2, now: NOW })
  assert.equal(r.to, undefined)
  assert.equal(readFileSync(s2.configPath, "utf8"), ROLES_CONFIG)
})

test("autoSwitchEnabled: quoted false is honored", () => {
  for (const v of ['"false"', "'false'", "false", '"off"', "No"]) assert.equal(W.autoSwitchEnabled(`freeModelWatch:\n  autoSwitch: ${v}\n`), false, v)
  assert.equal(W.autoSwitchEnabled("freeModelWatch:\n  autoSwitch: true\n"), true)
})

test("extension notice names the presets changed and the dropped effort note", async () => {
  const s = setup(ROLES_CONFIG)
  seedGone(s.stateDir, { "zeta-free": FREE("no-training", []) })
  const ctx = ctxOf()
  await start(makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, check: async () => {} }), ctx)
  const msg = ctx.notes.map(([m]) => m).join("\n")
  assert.match(msg, /preset/)
  assert.match(msg, /p1/)
  assert.match(msg, /dropped :high/)
})

test("useModel: a default-role refusal names the roles asked for", () => {
  const s = setup("modelRoles:\n  default: anthropic/x\n")
  seedState(s.stateDir, { models: { "zeta-free": FREE("no-training") } })
  assert.throws(() => W.useModel({ ...s, model: "zeta-free", roles: ["default"] }), /default role/)
})

// ---- review gaps: failed check keeps the count, role id never listed, lock overlap -------------------------------
test("autoSwitch hysteresis: missing once, then a failed check, then missing again switches (a failed check does not reset the count)", async () => {
  const s = setup(CFG_A)
  await run(s, fakeFetch({ models: listWithout(), html: ZDOCS }), NOW)
  await run(s, fakeFetch({ models: listWithout("a-free"), html: ZDOCS }), NOW + HOUR * 7)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined, "one missing check")
  await run(s, fakeFetch({ fail: "down" }), NOW + HOUR * 14)
  assert.equal(state(s).missing["a-free"], 1, "the failed check left the count alone")
  await run(s, fakeFetch({ models: listWithout("a-free"), html: ZDOCS }), NOW + HOUR * 21)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.deepEqual([r.from, r.to], ["a-free", "zeta-free"])
})

test("autoSwitch evidence: a -free role id that was never in any list is counted from the config, one check does nothing, the second moves it", async () => {
  const cfg = "modelRoles:\n  sub-small: opencode-go/ghost-free\n"
  const s = setup(cfg)
  const only = fakeFetch({ models: listWithout("a-free"), html: ZDOCS })
  await run(s, only, NOW)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined, "one counted check (the first run counts; ghost-free is in no list)")
  assert.equal(readFileSync(s.configPath, "utf8"), cfg)
  await run(s, only, NOW + HOUR * 7)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.deepEqual([r.from, r.to], ["ghost-free", "zeta-free"])
  assert.equal(readFileSync(s.configPath, "utf8"), "modelRoles:\n  sub-small: opencode-go/zeta-free\n")
})

// Deterministic overlap: one real process takes the switch lock and stops inside the write step (after the backup,
// before the rewrite) until released; seven more real processes start meanwhile. With a working lock all seven skip
// and there is one backup. Without it they switch on their own and add backups. No sleeps decide the outcome.
test("autoSwitch lock: seven processes started while another holds the lock all skip, and only one backup exists", async () => {
  const { spawn } = await import("node:child_process")
  const s = setup(ROLES_CONFIG)
  seedGone(s.stateDir, NEWFREE)
  const gate = tmp()
  const holding = join(gate, "holding")
  const release = join(gate, "release")
  const script = (hold) => `const W = await import(${JSON.stringify(SW)})
${hold ? `const { existsSync, writeFileSync } = await import("node:fs")
const beforeWrite = () => { writeFileSync(${JSON.stringify(holding)}, "1"); const a = new Int32Array(new SharedArrayBuffer(4)); while (!existsSync(${JSON.stringify(release)})) Atomics.wait(a, 0, 0, 5) }` : "const beforeWrite = undefined"}
process.stdout.write(JSON.stringify(W.autoSwitch({ stateDir: ${JSON.stringify(s.stateDir)}, configPath: ${JSON.stringify(s.configPath)}, now: ${NOW}, beforeWrite })))`
  const go = (hold) => new Promise((res, rej) => {
    let out = ""
    const c = spawn(process.execPath, ["--input-type=module", "-e", script(hold)])
    c.stdout.on("data", (d) => (out += d))
    c.on("error", rej)
    c.on("close", () => res(JSON.parse(out)))
  })
  const holder = go(true)
  assert.equal(await waitFor(() => existsSync(holding), 20000), true, "the holder reached the write step with the lock held")
  const others = await Promise.all(Array.from({ length: 7 }, () => go(false)))
  writeFileSync(release, "1")
  const first = await holder
  assert.ok(first.to, JSON.stringify(first))
  assert.deepEqual(others.map((o) => o.reason), Array(7).fill("another session is switching"))
  assert.equal(readdirSync(join(s.stateDir, "backups")).length, 1)
})

test("autoSwitch hysteresis: checks run back to back (a person forcing `check`) count once; one MISSING_GAP_MS later it counts again", async () => {
  const s = setup(CFG_A)
  const gone = fakeFetch({ models: listWithout("a-free"), html: ZDOCS })
  await run(s, fakeFetch({ models: listWithout(), html: ZDOCS }), NOW)
  await run(s, gone, NOW + HOUR * 7)
  await run(s, gone, NOW + HOUR * 7 + 1000)
  await run(s, gone, NOW + HOUR * 7 + 60 * 1000)
  assert.equal(state(s).missing["a-free"], 1, "three checks within a minute count as one")
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined)
  await run(s, gone, NOW + HOUR * 7 + W.MISSING_GAP_MS)
  assert.equal(state(s).missing["a-free"], 2)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, "zeta-free")
})

test("autoSwitch hysteresis: a model that reappears in a back-to-back check still clears its count", async () => {
  const s = setup(CFG_A)
  await run(s, fakeFetch({ models: listWithout("a-free"), html: ZDOCS }), NOW)
  await run(s, fakeFetch({ models: listWithout(), html: ZDOCS }), NOW + 1000)
  assert.equal(state(s).missing["a-free"], undefined)
})

// A clock that was wrong and then corrected leaves countedAt in the future; counting must recover, not stall.
const withFutureCountedAt = async (s) => {
  await run(s, fakeFetch({ models: listWithout(), html: ZDOCS }), NOW)
  const p = join(s.stateDir, "state.json")
  writeFileSync(p, JSON.stringify({ ...state(s), countedAt: NOW + 365 * 24 * HOUR }))
}

test("autoSwitch hysteresis: a countedAt in the future does not block counting; two checks an hour or more apart switch", async () => {
  const s = setup(CFG_A)
  await withFutureCountedAt(s)
  const gone = fakeFetch({ models: listWithout("a-free"), html: ZDOCS })
  await run(s, gone, NOW + HOUR * 7)
  assert.equal(state(s).missing["a-free"], 1)
  assert.equal(state(s).countedAt, NOW + HOUR * 7, "countedAt was reset to now")
  await run(s, gone, NOW + HOUR * 14)
  const r = W.autoSwitch({ ...s, now: NOW })
  assert.deepEqual([r.from, r.to], ["a-free", "zeta-free"])
})

test("autoSwitch hysteresis: after a future countedAt, back-to-back checks still count once", async () => {
  const s = setup(CFG_A)
  await withFutureCountedAt(s)
  const gone = fakeFetch({ models: listWithout("a-free"), html: ZDOCS })
  await run(s, gone, NOW + HOUR * 7)
  await run(s, gone, NOW + HOUR * 7 + 1000)
  assert.equal(state(s).missing["a-free"], 1)
  assert.equal(W.autoSwitch({ ...s, now: NOW }).to, undefined)
})
const SMALL_SYNC_CONFIG = `# keep this unrelated setting byte-for-byte
modelRoles:
  default: anthropic/claude-opus-5-5:high
  sub-small: opencode-go/subq-savant-1.4-free
  sub-work: openai-codex/gpt-6.2-sol
task:
  agentModelOverrides:
    scout: "@sub-small, @claude-small"
    sonic: "@sub-small, @claude-small"
unrelated:
  enabled: true
retry:
  fallbackChains:
    opencode-go/subq-savant-1.4-free: [ anthropic/claude-sonnet-5-5 ]
    openai-codex/gpt-6-luna: [ anthropic/claude-haiku-5-5 ]
`

const renderedChain = (text, id) => {
  const line = text.split("\n").find((l) => l.trimStart().startsWith(`${id}:`))
  return line?.slice(line.indexOf(":") + 1).trim()
}
const renderedOverride = (text, agent) => {
  const line = text.split("\n").find((l) => l.includes(`${agent}:`))
  return line?.slice(line.indexOf(":") + 1).trim()
}
const syncModels = (models) => fakeFetch({
  models: models.map((m) => m.type === "chat" && m.cost.text.input.price === 0
    ? { ...m, capabilities: { ...m.capabilities, tools: { supported: true } } }
    : m),
  html: docs(Object.fromEntries(models.filter((m) => m.type === "chat" && m.cost.text.input.price === 0).map((m) => [m.name, "No data training."]))),
})

test("refresh sync keeps an eligible primary, puts remaining eligible ids in deterministic order, and ends each retry chain at Haiku", async () => {
  const s = setup(SMALL_SYNC_CONFIG)
  const models = [
    model("subq-savant-1.4-free", "SubQ Savant 1.4 Free", 0, goTraining(false)),
    model("zeta-free", "Zeta Free", 0, goTraining(false)),
    model("alpha-free", "Alpha Free", 0, goTraining(false)),
    model("deepseek-v4.1-flash", "DeepSeek", 0.15),
    model("trainer-free", "Trainer Free", 0, goTraining(true)),
    model("nonchat-free", "Nonchat Free", 0, { type: "embedding" }),
  ]
  await run(s, syncModels(models))
  const out = readFileSync(s.configPath, "utf8")
  const expectedRoute = '"@sub-small, opencode-go/alpha-free, opencode-go/zeta-free, @claude-small"'
  for (const name of ["scout", "sonic", "Explore", "check", "codebase-locator"]) {
    assert.equal(renderedOverride(out, name), expectedRoute, `${name} tries every free candidate before Haiku`)
  }
  assert.equal(renderedChain(out, "opencode-go/subq-savant-1.4-free"), "[ opencode-go/alpha-free, opencode-go/zeta-free, anthropic/claude-haiku-5-5 ]")
  assert.equal(renderedChain(out, "opencode-go/alpha-free"), "[ opencode-go/zeta-free, anthropic/claude-haiku-5-5 ]")
  assert.equal(renderedChain(out, "opencode-go/zeta-free"), "[ anthropic/claude-haiku-5-5 ]")
  assert.doesNotMatch(out, /deepseek-v4\.1-flash.*alpha-free|trainer-free|nonchat-free/)
  assert.match(out, /unrelated:\n  enabled: true/)
})

test("refresh rebuilds the small retry walk when an alternative disappears, without discarding the eligible primary", async () => {
  const s = setup(SMALL_SYNC_CONFIG)
  const first = [
    model("subq-savant-1.4-free", "SubQ Savant 1.4 Free", 0, goTraining(false)),
    model("alpha-free", "Alpha Free", 0, goTraining(false)),
    model("zeta-free", "Zeta Free", 0, goTraining(false)),
  ]
  await run(s, syncModels(first))
  const second = [
    model("subq-savant-1.4-free", "SubQ Savant 1.4 Free", 0, goTraining(false)),
    model("zeta-free", "Zeta Free", 0, goTraining(false)),
  ]
  await run(s, syncModels(second), NOW + HOUR)
  const out = readFileSync(s.configPath, "utf8")
  assert.equal(renderedChain(out, "opencode-go/subq-savant-1.4-free"), "[ opencode-go/zeta-free, anthropic/claude-haiku-5-5 ]")
  assert.equal(renderedChain(out, "opencode-go/zeta-free"), "[ anthropic/claude-haiku-5-5 ]")
  assert.equal(renderedChain(out, "opencode-go/alpha-free"), undefined, "stale disappeared model chain is removed")
  assert.match(out, /sub-small: opencode-go\/subq-savant-1\.4-free/)
})

test("refresh leaves managed overrides byte-identical for a deliberately paid opencode-go sub-small", async () => {
  const paid = SMALL_SYNC_CONFIG.replace(
    "sub-small: opencode-go/subq-savant-1.4-free",
    "sub-small: opencode-go/deepseek-v4.1-flash",
  )
  const s = setup(paid)
  const models = [
    model("alpha-free", "Alpha Free", 0, goTraining(false)),
    model("zeta-free", "Zeta Free", 0, goTraining(false)),
  ]
  await run(s, syncModels(models))
  const out = readFileSync(s.configPath, "utf8")
  assert.equal(renderedOverride(out, "scout"), '"@sub-small, @claude-small"')
  assert.equal(renderedOverride(out, "sonic"), '"@sub-small, @claude-small"')
  for (const name of ["Explore", "check", "codebase-locator"]) assert.equal(renderedOverride(out, name), undefined, `${name} override stays absent`)
  assert.equal(renderedChain(out, "opencode-go/alpha-free"), "[ opencode-go/zeta-free, anthropic/claude-haiku-5-5 ]")
  assert.equal(renderedChain(out, "opencode-go/zeta-free"), "[ anthropic/claude-haiku-5-5 ]")
  await run(s, syncModels(models), NOW + HOUR)
  assert.equal(readFileSync(s.configPath, "utf8"), out, "paid choice stays untouched on a later refresh too")
})

test("refresh with zero eligible models leaves a safe Haiku fallback, and a later recovery restores the free walk", async () => {
  const s = setup(SMALL_SYNC_CONFIG)
  const ineligible = [
    model("trainer-free", "Trainer Free", 0, goTraining(true)),
    model("mystery-free", "Mystery Free", 0, goTraining(true)),
    model("deepseek-v4.1-flash", "DeepSeek", 0.15),
  ]
  await run(s, syncModels(ineligible))
  let out = readFileSync(s.configPath, "utf8")
  assert.equal(renderedChain(out, "opencode-go/subq-savant-1.4-free"), "[ anthropic/claude-haiku-5-5 ]")
  assert.equal(renderedOverride(out, "scout"), '"@claude-small"', "missing primary is excluded from the managed startup route")
  assert.doesNotMatch(out, /trainer-free|mystery-free|deepseek-v4\.1-flash/)
  const recovered = [
    model("subq-savant-1.4-free", "SubQ Savant 1.4 Free", 0, goTraining(false)),
    model("alpha-free", "Alpha Free", 0, goTraining(false)),
  ]
  await run(s, syncModels(recovered), NOW + 2 * HOUR)
  out = readFileSync(s.configPath, "utf8")
  assert.equal(renderedChain(out, "opencode-go/subq-savant-1.4-free"), "[ opencode-go/alpha-free, anthropic/claude-haiku-5-5 ]")
  assert.equal(renderedChain(out, "opencode-go/alpha-free"), "[ anthropic/claude-haiku-5-5 ]")
})

test("refresh opt-out preserves the config, and an unchanged eligible list performs no second write", async () => {
  const optedOut = `${SMALL_SYNC_CONFIG}freeModelWatch:\n  autoSwitch: false\n`
  const s = setup(optedOut)
  const models = [
    model("subq-savant-1.4-free", "SubQ Savant 1.4 Free", 0, goTraining(false)),
    model("alpha-free", "Alpha Free", 0, goTraining(false)),
  ]
  await run(s, syncModels(models))
  const untouched = readFileSync(s.configPath, "utf8")
  assert.equal(untouched, optedOut)
  const t = setup(SMALL_SYNC_CONFIG)
  await run(t, syncModels(models))
  const first = readFileSync(t.configPath, "utf8")
  assert.equal(renderedChain(first, "opencode-go/subq-savant-1.4-free"), "[ opencode-go/alpha-free, anthropic/claude-haiku-5-5 ]")
  await run(t, syncModels(models), NOW + HOUR)
  assert.equal(readFileSync(t.configPath, "utf8"), first, "idempotent refresh does not rewrite config")
})
test("refresh honors explicit allowTrains for the opted-in beam/iceman pair", async () => {
  const cfg = `${SMALL_SYNC_CONFIG.replaceAll("opencode-go/subq-savant-1.4-free", "opencode-go/beam-contributor")}freeModelWatch:\n  allowTrains: true\n`
  const s = setup(cfg)
  const models = [
    model("beam-contributor", "Beam Contributor", 0, goTraining(true)),
    model("iceman-contributor-free", "Iceman Contributor Free", 0, goTraining(true)),
  ]
  await run(s, syncModels(models))
  const out = readFileSync(s.configPath, "utf8")
  const expected = "[ opencode-go/iceman-contributor-free, anthropic/claude-haiku-5-5 ]"
  assert.equal(renderedChain(out, "opencode-go/beam-contributor"), expected)
  assert.equal(renderedOverride(out, "scout"), '"@sub-small, opencode-go/iceman-contributor-free, @claude-small"')
})

test("CLI opt-in selection keeps trains and unknown models as the active route during refresh", async () => {
  for (const [id, flag, terms, docsText] of [
    ["beam-contributor", "--allow-trains", "trains", "Permission to train models."],
    ["mystery-free", "--allow-unknown", "unknown", "Unclear."],
  ]) {
    const s = setup(SMALL_SYNC_CONFIG)
    await run(s, fakeFetch({
      models: [model(id, id, 0, { ...goTraining(terms === "trains"), capabilities: { tools: { supported: true } } })],
      html: docs({ [id]: docsText }),
    }))
    const cli = join(dir, "cli.mjs")
    const selected = spawnSync(process.execPath, [cli, "use", `opencode-go/${id}`, flag], {
      encoding: "utf8",
      env: { ...process.env, OMP_FREE_MODELS_STATE_DIR: s.stateDir, OMP_FREE_MODELS_CONFIG: s.configPath },
    })
    assert.equal(selected.status, 0, selected.stderr)
    await run(s, fakeFetch({
      models: [
        model(id, id, 0, { ...goTraining(terms === "trains"), capabilities: { tools: { supported: true } } }),
        model("safe-free", "Safe Free", 0, { ...goTraining(false), capabilities: { tools: { supported: true } } }),
      ],
      html: docs({ [id]: docsText, "Safe Free": "No data training." }),
    }), NOW + HOUR)
    const out = readFileSync(s.configPath, "utf8")
    assert.equal(state(s).models[id].terms, terms)
    assert.equal(state(s).models[id].tools, true)
    assert.equal(state(s).models[id].deprecated, false)
    assert.match(out, new RegExp(`sub-small: opencode-go/${id}`))
    assert.equal(renderedOverride(out, "scout"), '"@sub-small, opencode-go/safe-free, @claude-small"', id)
    assert.equal(renderedChain(out, `opencode-go/${id}`), "[ opencode-go/safe-free, anthropic/claude-haiku-5-5 ]")
  }
})

test("CLI use refuses during a live check without changing config or state", async () => {
  const config = SMALL_SYNC_CONFIG.replace("opencode-go/subq-savant-1.4-free", "opencode-go/train-choice")
  const s = setup(config)
  await run(s, fakeFetch({
    models: [model("train-choice", "Train Choice", 0, { ...goTraining(true), capabilities: { tools: { supported: true } } })],
    html: docs({ "Train Choice": "Permission to train models." }),
  }))
  const beforeConfig = readFileSync(s.configPath, "utf8")
  const beforeState = readFileSync(join(s.stateDir, "state.json"), "utf8")
  writeFileSync(join(s.stateDir, "check.lock"), JSON.stringify({ pid: process.pid, at: Date.now(), nonce: "busy" }))
  try {
    const result = spawnSync(process.execPath, [join(dir, "cli.mjs"), "use", "opencode-go/train-choice", "--allow-trains"], {
      encoding: "utf8",
      env: { ...process.env, OMP_FREE_MODELS_STATE_DIR: s.stateDir, OMP_FREE_MODELS_CONFIG: s.configPath },
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /check is in progress/i)
    assert.equal(readFileSync(s.configPath, "utf8"), beforeConfig)
    assert.equal(readFileSync(join(s.stateDir, "state.json"), "utf8"), beforeState)
  } finally {
    try { unlinkSync(join(s.stateDir, "check.lock")) } catch {}
  }
})

test("CLI use records an already-active opt-in selection and refresh preserves it", async () => {
  const config = SMALL_SYNC_CONFIG.replace("opencode-go/subq-savant-1.4-free", "opencode-go/beam-contributor")
  const s = setup(config)
  const candidate = model("beam-contributor", "Beam", 0, { ...goTraining(true), capabilities: { tools: { supported: true } } })
  await run(s, fakeFetch({ models: [candidate], html: docs({ Beam: "Permission to train models." }) }))
  const selected = spawnSync(process.execPath, [join(dir, "cli.mjs"), "use", "opencode-go/beam-contributor", "--allow-trains"], {
    encoding: "utf8",
    env: { ...process.env, OMP_FREE_MODELS_STATE_DIR: s.stateDir, OMP_FREE_MODELS_CONFIG: s.configPath },
  })
  assert.equal(selected.status, 0, selected.stderr)
  assert.equal(W.loadState(s.stateDir).explicitSelections["beam-contributor"].terms, "trains")
  await run(s, fakeFetch({
    models: [candidate, model("safe-free", "Safe", 0, { ...goTraining(false), capabilities: { tools: { supported: true } } })],
    html: docs({ Beam: "Permission to train models.", Safe: "No data training." }),
  }), NOW + HOUR)
  const out = readFileSync(s.configPath, "utf8")
  assert.equal(renderedOverride(out, "scout"), '"@sub-small, opencode-go/safe-free, @claude-small"')
})

test("CLI opt-in evidence expires when the selected model terms change, with auto-switch enabled", async () => {
  const config = SMALL_SYNC_CONFIG.replace("opencode-go/subq-savant-1.4-free", "opencode-go/custom-free")
  const s = setup(config)
  const candidate = model("custom-free", "Custom", 0, { ...goTraining(false), capabilities: { tools: { supported: true } } })
  await run(s, fakeFetch({ models: [candidate], html: docs({ Custom: "No data training." }) }))
  const selected = spawnSync(process.execPath, [join(dir, "cli.mjs"), "use", "opencode-go/custom-free"], {
    encoding: "utf8",
    env: { ...process.env, OMP_FREE_MODELS_STATE_DIR: s.stateDir, OMP_FREE_MODELS_CONFIG: s.configPath },
  })
  assert.equal(selected.status, 0, selected.stderr)
  assert.equal(W.loadState(s.stateDir).explicitSelections["custom-free"].terms, "no-training")
  await run(s, fakeFetch({
    models: [
      model("custom-free", "Custom", 0, { ...goTraining(true), capabilities: { tools: { supported: true } } }),
      model("safe-free", "Safe", 0, { ...goTraining(false), capabilities: { tools: { supported: true } } }),
    ],
    html: docs({ Custom: "Permission to train models.", Safe: "No data training." }),
  }), NOW + HOUR)
  const out = readFileSync(s.configPath, "utf8")
  assert.equal(W.loadState(s.stateDir).explicitSelections["custom-free"], undefined)
  assert.equal(renderedOverride(out, "scout"), '"opencode-go/safe-free, @claude-small"')
})

test("refresh inserts managed chains before an unrelated sibling and preserves custom overrides", async () => {
  const cfg = `${SMALL_SYNC_CONFIG.replace(
    "    opencode-go/subq-savant-1.4-free: [ anthropic/claude-sonnet-5-5 ]",
    "    openai-codex/custom: [ anthropic/claude-sonnet-5-5 ]",
  )}\n`
  const custom = cfg.replace('    scout: "@sub-small, @claude-small"', '    scout: "@custom-role, @claude-small"')
  const s = setup(custom)
  await run(s, syncModels([
    model("subq-savant-1.4-free", "SubQ Savant 1.4 Free", 0, goTraining(false)),
    model("alpha-free", "Alpha Free", 0, goTraining(false)),
  ]))
  const out = readFileSync(s.configPath, "utf8")
  assert.ok(out.indexOf("opencode-go/subq-savant-1.4-free:") < out.indexOf("openai-codex/custom:"), "managed chain remains before sibling")
  assert.equal(renderedOverride(out, "scout"), '"@custom-role, @claude-small"')
})

test("syncCachedRoutes applies trusted cached state without a network fetch", () => {
  const s = setup(SMALL_SYNC_CONFIG)
  seedState(s.stateDir, { checkedAt: NOW, models: {
    "subq-savant-1.4-free": { ...FREE("no-training"), tools: true, deprecated: false },
    "alpha-free": { ...FREE("no-training"), tools: true, deprecated: false },
  } })
  const r = W.syncCachedRoutes({ stateDir: s.stateDir, configPath: s.configPath })
  assert.equal(r.changed, true)
  const out = readFileSync(s.configPath, "utf8")
  assert.equal(renderedChain(out, "opencode-go/subq-savant-1.4-free"), "[ opencode-go/alpha-free, anthropic/claude-haiku-5-5 ]")
})
test("syncCachedRoutes uses only the active top-level sub-small in the shipped seed", () => {
  const shipped = readFileSync(join(ompRoot, "config.yml"), "utf8")
  const s = setup(shipped)
  seedState(s.stateDir, {
    checkedAt: NOW,
    models: {
      "subq-savant-1.4-free": { ...FREE("no-training"), tools: true, deprecated: false },
      "alpha-free": { ...FREE("no-training"), tools: true, deprecated: false },
      "zeta-free": { ...FREE("no-training"), tools: true, deprecated: false },
    },
  })
  const r = W.syncCachedRoutes({ stateDir: s.stateDir, configPath: s.configPath })
  assert.equal(r.changed, true)
  const out = readFileSync(s.configPath, "utf8")
  assert.match(out, /opencode-go\/subq-savant-1\.4-free: \[ opencode-go\/alpha-free, opencode-go\/zeta-free, anthropic\/claude-haiku-5-5 \]/)
  assert.match(out, /claude-opus:\n[\s\S]*?sub-small: anthropic\/claude-haiku-5-5/)
  assert.equal(W.currentSubSmall(`modelRoles:\n  sub-small: "opencode-go/subq-savant-1.4-free"\nmodelPresets:\n  p:\n    modelRoles:\n      sub-small: opencode-go/other-free`), "subq-savant-1.4-free")
})

test("syncCachedRoutes respects an explicit non-Go or absent sub-small choice", () => {
  for (const config of [
    SMALL_SYNC_CONFIG.replace("sub-small: opencode-go/subq-savant-1.4-free", "sub-small: anthropic/claude-haiku-5-5"),
    SMALL_SYNC_CONFIG.replace("  sub-small: opencode-go/subq-savant-1.4-free\n", ""),
  ]) {
    const s = setup(config)
    seedState(s.stateDir, {
      checkedAt: NOW,
      models: {
        "subq-savant-1.4-free": { ...FREE("no-training"), tools: true, deprecated: false },
        "alpha-free": { ...FREE("no-training"), tools: true, deprecated: false },
      },
    })
    assert.equal(W.syncCachedRoutes({ stateDir: s.stateDir, configPath: s.configPath }).changed, false)
    assert.equal(readFileSync(s.configPath, "utf8"), config)
  }
})

test("legacy cached models without capability metadata leave config unchanged until a successful refresh", async () => {
  const s = setup(SMALL_SYNC_CONFIG)
  const before = readFileSync(s.configPath, "utf8")
  seedState(s.stateDir, {
    checkedAt: NOW,
    models: { "subq-savant-1.4-free": FREE("no-training"), "alpha-free": FREE("no-training") },
  })
  assert.equal(W.syncCachedRoutes({ stateDir: s.stateDir, configPath: s.configPath }).changed, false)
  assert.equal(readFileSync(s.configPath, "utf8"), before)
  const failed = await run(s, fakeFetch({ fail: "offline" }), NOW + HOUR)
  assert.equal(failed.ok, false)
  assert.equal(readFileSync(s.configPath, "utf8"), before)
  await run(s, syncModels([
    model("subq-savant-1.4-free", "SubQ Savant 1.4 Free", 0, goTraining(false)),
    model("alpha-free", "Alpha Free", 0, goTraining(false)),
  ]), NOW + 2 * HOUR)
  assert.equal(renderedChain(readFileSync(s.configPath, "utf8"), "opencode-go/subq-savant-1.4-free"), "[ opencode-go/alpha-free, anthropic/claude-haiku-5-5 ]")
})

test("onEveryStart forces one asynchronous refresh despite a fresh saved check, while opt-out stays untouched", async () => {
  const config = `${SMALL_SYNC_CONFIG}freeModelWatch:
  onEveryStart: true
`
  const s = setup(config)
  seedState(s.stateDir, { checkedAt: NOW, models: { "subq-savant-1.4-free": FREE("no-training") } })
  let checks = 0
  const pi = { handlers: {}, on(name, handler) { this.handlers[name] = handler } }
  makeExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
    check: async () => { checks++; return run(s, syncModels([
      model("subq-savant-1.4-free", "SubQ Savant 1.4 Free", 0, goTraining(false)),
      model("alpha-free", "Alpha Free", 0, goTraining(false)),
    ])) },
  })(pi)
  await pi.handlers.session_start({}, ctxOf())
  await waitFor(() => checks === 1)
  assert.equal(renderedChain(readFileSync(s.configPath, "utf8"), "opencode-go/subq-savant-1.4-free"), "[ opencode-go/alpha-free, anthropic/claude-haiku-5-5 ]")
  const optedOut = setup(`${SMALL_SYNC_CONFIG}freeModelWatch:
  onEveryStart: false
`)
  seedState(optedOut.stateDir, { checkedAt: NOW, models: { "subq-savant-1.4-free": FREE("no-training") } })
  let skipped = 0
  const offPi = { handlers: {}, on(name, handler) { this.handlers[name] = handler } }
  makeExtension({ stateDir: optedOut.stateDir, configPath: optedOut.configPath, now: () => NOW, check: async () => { skipped++ } })(offPi)
  await offPi.handlers.session_start({}, ctxOf())
  await idle()
  assert.equal(skipped, 0)
})

// ---- asynchronous free-model refresh contract ------------------------------------------------------------
const toolModel = (id, name, over = {}) => model(id, name, 0, {
  capabilities: { tools: { supported: true } },
  ...goTraining(false),
  ...over,
})
const WATCH_CONFIG = `${CONFIG}freeModelWatch:
  onEveryStart: true
`
const watchSetup = (config = WATCH_CONFIG) => setup(config)
const spawnFor = (handlers, declared = "@sub-small, @sub-work") =>
  handlers.before_subagent_spawn(spawnEvent({
    declared,
    roles: { "sub-small": "opencode-go/subq-savant-1.4-free", "sub-work": "openai-codex/gpt-6.2-sol" },
  }))

test("onEveryStart refreshes a gone sub-small to a new primary and synchronizes chains and selectors", async () => {
  const config = `modelRoles:
  sub-small: opencode-go/old-free
task:
  agentModelOverrides:
    scout: "@sub-small, @claude-small"
    sonic: "@sub-small, @claude-small"
    Explore: "@sub-small, @claude-small"
    check: "@sub-small, @claude-small"
    codebase-locator: "@sub-small, @claude-small"
retry:
  fallbackChains:
    opencode-go/old-free: [ anthropic/claude-haiku-5-5 ]
freeModelWatch:
  onEveryStart: true
`
  const s = setup(config)
  seedState(s.stateDir, {
    checkedAt: NOW,
    models: { "old-free": { ...FREE("no-training"), tools: true, deprecated: false } },
  })
  const models = [
    model("zeta-free", "Zeta Free", 0, goTraining(false)),
    model("alpha-free", "Alpha Free", 0, goTraining(false)),
  ]
  const pi = fakePi()
  makeTestExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
    check: async () => run(s, syncModels(models)),
  })(pi)
  await pi.handlers.session_start({}, ctxOf())
  assert.equal(await waitFor(() => readFileSync(s.configPath, "utf8").includes("sub-small: opencode-go/alpha-free")), true)
  const out = readFileSync(s.configPath, "utf8")
  assert.equal(renderedChain(out, "opencode-go/alpha-free"), "[ opencode-go/zeta-free, anthropic/claude-haiku-5-5 ]")
  assert.equal(renderedChain(out, "opencode-go/zeta-free"), "[ anthropic/claude-haiku-5-5 ]")
  assert.doesNotMatch(out, /opencode-go\/old-free:/)
  for (const name of ["scout", "sonic", "Explore", "check", "codebase-locator"])
    assert.equal(renderedOverride(out, name), '"@sub-small, opencode-go/zeta-free, @claude-small"', name)
})

test("onEveryStart preserves both CLI opt-in choices through the real session and spawn hooks", async () => {
  for (const [id, flag, terms, text] of [
    ["train-choice", "--allow-trains", "trains", "Permission to train models."],
    ["mystery-choice", "--allow-unknown", "unknown", "Unclear."],
  ]) {
    const config = `${SMALL_SYNC_CONFIG.replaceAll("subq-savant-1.4-free", id)}freeModelWatch:
  onEveryStart: true
`
    const s = watchSetup(config)
    const selectedModel = toolModel(id, id, { ...goTraining(terms === "trains") })
    const alternative = toolModel("aaa-free", "AAA Free")
    const catalog = { models: [selectedModel, alternative], html: docs({ [id]: text, "AAA Free": "No data training." }) }
    await run(s, fakeFetch(catalog))
    const selected = spawnSync(process.execPath, [join(dir, "cli.mjs"), "use", `opencode-go/${id}`, flag], {
      encoding: "utf8",
      env: { ...process.env, OMP_FREE_MODELS_STATE_DIR: s.stateDir, OMP_FREE_MODELS_CONFIG: s.configPath },
    })
    assert.equal(selected.status, 0, selected.stderr)
    let checked = false
    const pi = fakePi()
    makeTestExtension({
      stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
      check: async () => {
        const result = await run(s, fakeFetch(catalog), NOW + HOUR)
        checked = true
        return result
      },
    })(pi)
    await pi.handlers.session_start({}, ctxOf())
    assert.equal(await waitFor(() => checked), true)
    const out = readFileSync(s.configPath, "utf8")
    assert.match(out, new RegExp(`sub-small: opencode-go/${id}`))
    assert.equal(renderedOverride(out, "scout"), '"@sub-small, opencode-go/aaa-free, @claude-small"', out)
    assert.equal(renderedChain(out, `opencode-go/${id}`), "[ opencode-go/aaa-free, anthropic/claude-haiku-5-5 ]")
    assert.equal(await pi.handlers.before_subagent_spawn({
      type: "before_subagent_spawn", modelRole: "sub-small", patterns: [`opencode-go/${id}`],
    }), undefined)
  }
})

test("onEveryStart refreshes despite recent state, assigns the first eligible tool model, and runs once per launch", async () => {
  const s = watchSetup()
  seedState(s.stateDir, { checkedAt: NOW, nextTryAfter: NOW + HOUR, models: { "old-free": FREE("no-training") } })
  const candidate = toolModel("muse-free", "Muse Free")
  let checks = 0
  const ctx = ctxOf()
  const pi = fakePi()
  makeTestExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
    check: async () => { checks++; return run(s, fakeFetch({ models: [candidate], html: docs({ "Muse Free": "No data training." }) })) },
  })(pi)
  await pi.handlers.session_start({}, ctx)
  assert.equal(await waitFor(() => readFileSync(s.configPath, "utf8").includes("sub-small: opencode-go/muse-free")), true)
  assert.equal(checks, 1)
  assert.deepEqual((await spawnFor(pi.handlers)).model, ["opencode-go/muse-free", "openai-codex/gpt-6.2-sol"])
})

test("refresh preserves paid and nonmatching preset sub-small roles while replacing every known-free source", async () => {
  const config = `modelRoles:
  sub-small: opencode-go/old-free
retry:
  fallbackChains:
    opencode-go/old-free: [ opencode-go/deepseek-v4.1-flash ]
modelPresets:
  active:
    modelRoles:
      sub-small: opencode-go/other-free:high
  paid:
    modelRoles:
      sub-small: opencode-go/paid-glm
`
  const s = watchSetup(`${config}\nfreeModelWatch:\n  onEveryStart: true\n`)
  seedState(s.stateDir, {
    checkedAt: NOW,
    models: { "muse-free": { ...FREE("no-training", ["high"]), tools: true, deprecated: false } },
  })
  const pi = fakePi()
  makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, check: async () => {} })(pi)
  await pi.handlers.session_start({}, ctxOf())
  assert.equal(await waitFor(() => readFileSync(s.configPath, "utf8").includes("sub-small: opencode-go/muse-free")), true)
  const text = readFileSync(s.configPath, "utf8")
  assert.match(text, /sub-small: opencode-go\/muse-free/)
  assert.match(text, /sub-small: opencode-go\/muse-free:high/)
  assert.match(text, /sub-small: opencode-go\/paid-glm/)
  assert.match(text, /opencode-go\/muse-free: \[ opencode-go\/deepseek-v4.1-flash \]/)
})

test("same-session spawn routing replaces every changed source, preserves supported effort and later fallbacks", async () => {
  const config = `modelRoles:
  sub-small: opencode-go/old-free
modelPresets:
  active:
    modelRoles:
      sub-small: opencode-go/other-free:high
`
  const s = watchSetup(`${config}\nfreeModelWatch:\n  onEveryStart: true\n`)
  seedState(s.stateDir, {
    checkedAt: NOW,
    models: { "muse-free": { ...FREE("no-training", ["high"]), tools: true, deprecated: false } },
  })
  const pi = fakePi()
  makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, check: async () => {} })(pi)
  await pi.handlers.session_start({}, ctxOf())
  await waitFor(() => readFileSync(s.configPath, "utf8").includes("sub-small: opencode-go/muse-free"))
  const out = await pi.handlers.before_subagent_spawn({
    modelRole: "sub-small",
    patterns: ["opencode-go/other-free:high", "opencode-go/paid-glm:low", "openai-codex/fallback"],
  })
  assert.deepEqual(out.model, ["opencode-go/muse-free:high", "opencode-go/paid-glm:low", "openai-codex/fallback"])
})

test("a pending refresh never blocks startup or spawn, and later refresh preserves fallback and unrelated roles", { timeout: 5000 }, async () => {
  const s = watchSetup()
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const pi = fakePi()
  makeTestExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
    check: async () => { await pending; return run(s, fakeFetch({ models: [toolModel("muse-free", "Muse Free")], html: docs({ "Muse Free": "No data training." }) })) },
  })(pi)
  const started = Date.now()
  await pi.handlers.session_start({}, ctxOf())
  assert.ok(Date.now() - started < 300)
  assert.equal(typeof pi.handlers.before_subagent_spawn, "function")
  assert.equal(await pi.handlers.before_subagent_spawn(spawnEvent({
    declared: "@sub-small", roles: { "sub-small": "opencode-go/subq-savant-1.4-free" },
  })), undefined)
  release()
  assert.equal(await waitFor(() => readFileSync(s.configPath, "utf8").includes("sub-small: opencode-go/muse-free")), true)
  const out = await spawnFor(pi.handlers)
  assert.deepEqual(out.model, ["opencode-go/muse-free", "openai-codex/gpt-6.2-sol"])
  assert.equal(await pi.handlers.before_subagent_spawn(spawnEvent({
    declared: "@sub-work", roles: { "sub-work": "openai-codex/gpt-6.2-sol" },
  })), undefined)
})

test("refresh selection rejects paid, unknown, non-tool and training models unless allowTrains is opted in", async () => {
  const rejected = [
    model("paid-model", "Paid", 0.01, { capabilities: { tools: { supported: true } } }),
    toolModel("iceman-contributor-free", "Iceman Contributor Free", { ...goTraining(true) }),
    toolModel("mystery-free", "Mystery"),
    toolModel("no-tools-free", "No Tools", { capabilities: { tools: { supported: false } } }),
  ]
  const s = watchSetup()
  seedState(s.stateDir, { checkedAt: NOW, models: {} })
  const pi = fakePi()
  makeTestExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
    check: async () => run(s, fakeFetch({ models: rejected, html: docs({ "Iceman Contributor Free": "Permission to train models.", "Mystery": "Unclear.", "No Tools": "No data training." }) })),
  })(pi)
  await pi.handlers.session_start({}, ctxOf())
  await idle()
  assert.equal(readFileSync(s.configPath, "utf8"), WATCH_CONFIG)
})

test("allowTrains permits a training candidate first, then a later no-training candidate promotes it", async () => {
  const s = watchSetup(WATCH_CONFIG.replace("onEveryStart: true", "onEveryStart: true\n  allowTrains: true"))
  const train = toolModel("train-free", "Train Free", { ...goTraining(true) })
  const safe = toolModel("safe-free", "Safe Free")
  const pi = fakePi()
  let models = [train]
  makeTestExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
    check: async () => run(s, fakeFetch({ models, html: docs({ "Train Free": "Permission to train models.", "Safe Free": "No data training." }) })),
  })(pi)
  await pi.handlers.session_start({}, ctxOf())
  assert.equal(await waitFor(() => readFileSync(s.configPath, "utf8").includes("sub-small: opencode-go/train-free")), true)
  models = [train, safe]
  await pi.handlers.session_start({}, ctxOf())
  assert.equal(await waitFor(() => readFileSync(s.configPath, "utf8").includes("sub-small: opencode-go/safe-free")), true)
})

test("disabled or failed watch leaves config untouched, and legacy config keeps its existing recent-state behavior", async () => {
  for (const [config, expectedChecks, failure] of [
    [`${CONFIG}freeModelWatch:\n  onEveryStart: false\n`, 0, false],
    [`${CONFIG}freeModelWatch:\n  onEveryStart: true\n  autoSwitch: false\n`, 1, false],
    [WATCH_CONFIG, 1, true],
  ]) {
    const s = watchSetup(config)
    seedState(s.stateDir, { checkedAt: NOW, nextTryAfter: NOW + HOUR })
    let checks = 0
    const pi = fakePi()
    makeTestExtension({
      stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
      check: async () => { checks++; if (failure) throw new Error("offline"); return { ok: true } },
    })(pi)
    await pi.handlers.session_start({}, ctxOf())
    await idle()
    assert.equal(checks, expectedChecks)
    assert.equal(readFileSync(s.configPath, "utf8"), config)
  }
  const s = setup(CONFIG)
  seedState(s.stateDir, { checkedAt: NOW })
  let checks = 0
  const pi = fakePi()
  makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, check: async () => { checks++ } })(pi)
  await pi.handlers.session_start({}, ctxOf())
  await idle()
  assert.equal(checks, 0)
  const sub = fakePi()
  let subChecks = 0
  makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, check: async () => { subChecks++ } })(sub)
  await sub.handlers.session_start({}, ctxOf("sub"))
  await idle()
  assert.equal(subChecks, 0)
})

test("autoSwitch false does not remap a spawn after an external sub-small edit during the catalog check", async () => {
  const config = `${WATCH_CONFIG.replace("onEveryStart: true", "onEveryStart: true\n  autoSwitch: false")}`
  const s = watchSetup(config)
  seedState(s.stateDir, {
    checkedAt: NOW,
    models: {
      "subq-savant-1.4-free": { ...FREE("no-training"), tools: true, deprecated: false },
      "safe-free": { ...FREE("no-training"), tools: true, deprecated: false },
    },
  })
  const externallyEdited = config.replace("sub-small: opencode-go/subq-savant-1.4-free", "sub-small: opencode-go/safe-free")
  assert.notEqual(externallyEdited, config)
  let checked = false
  const pi = fakePi()
  makeTestExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
    check: async () => {
      writeFileSync(s.configPath, externallyEdited)
      checked = true
      return { ok: true }
    },
  })(pi)
  await pi.handlers.session_start({}, ctxOf())
  assert.equal(await waitFor(() => checked), true)
  const event = { type: "before_subagent_spawn", modelRole: "sub-small", patterns: ["opencode-go/subq-savant-1.4-free"] }
  const remap = await pi.handlers.before_subagent_spawn(event)
  assert.equal(remap, undefined)
  assert.equal(readFileSync(s.configPath, "utf8"), externallyEdited)
})

test("refresh rejects public status deprecated models but keeps beta, absent, and boolean statuses safe", async () => {
  const s = watchSetup()
  const models = [
    toolModel("a-deprecated-free", "Deprecated Free", { status: "deprecated", deprecated: false }),
    toolModel("aa-legacy-deprecated-free", "Legacy Deprecated Free", { deprecated: true }),
    toolModel("b-beta-free", "Beta Free", { status: "beta" }),
    toolModel("c-boolean-free", "Boolean Free", { status: false }),
    toolModel("d-absent-free", "Absent Free"),
  ]
  const html = docs({
    "Deprecated Free": "No data training.",
    "Legacy Deprecated Free": "No data training.",
    "Beta Free": "No data training.",
    "Boolean Free": "No data training.",
    "Absent Free": "No data training.",
  })
  const pi = fakePi()
  makeTestExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW,
    check: async () => run(s, fakeFetch({ models, html })),
  })(pi)
  await pi.handlers.session_start({}, ctxOf())
  assert.equal(await waitFor(() => /sub-small: opencode-go\/(?:a-deprecated-free|b-beta-free)/.test(readFileSync(s.configPath, "utf8"))), true)
  const text = readFileSync(s.configPath, "utf8")
  assert.doesNotMatch(text, /sub-small: opencode-go\/(?:a-deprecated-free|aa-legacy-deprecated-free)/)
  assert.equal(state(s).models["aa-legacy-deprecated-free"].deprecated, true)
})

test("overlapping real checks share one lock, then both route stale efforts and preserve fallback after one rewrite", async () => {
  const s = watchSetup()
  const candidate = toolModel("muse-free", "Muse Free", { capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ["high"] } } })
  const html = docs({ "Muse Free": "No data training." })
  let release
  const gated = new Promise((resolve) => { release = resolve })
  let fetches = 0
  const fetchImpl = async (url) => {
    fetches++
    await gated
    return String(url).includes("/docs/") ? resp(html) : resp({ object: "list", data: [candidate] })
  }
  const a = fakePi()
  const b = fakePi()
  let enterSecondCheck
  const secondCheckEntered = new Promise((resolve) => { enterSecondCheck = resolve })
  makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, fetchImpl, check: () => run(s, fetchImpl, NOW) })(a)
  makeTestExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, fetchImpl,
    check: () => { enterSecondCheck(); return run(s, fetchImpl, NOW) },
  })(b)
  await a.handlers.session_start({}, ctxOf())
  assert.equal(await waitFor(() => fetches === 2), true, "first check reached both fetches")
  await b.handlers.session_start({}, ctxOf())
  await secondCheckEntered
  assert.equal(fetches, 2, "second session was blocked by check.lock before release")
  assert.equal(existsSync(join(s.stateDir, "check.lock")), true)
  const stale = spawnEvent({
    declared: "@sub-small",
    roles: { "sub-small": "opencode-go/subq-savant-1.4-free:high, opencode-go/paid-fallback:low, openai-codex/fallback" },
  })
  assert.equal(await a.handlers.before_subagent_spawn(stale), undefined)
  assert.equal(await b.handlers.before_subagent_spawn(stale), undefined)
  release()
  const routed = spawnEvent({
    declared: "@sub-small",
    roles: { "sub-small": "opencode-go/subq-savant-1.4-free:high, opencode-go/paid-fallback:low, openai-codex/fallback" },
  })
  let routedA
  let routedB
  assert.equal(await waitFor(() => {
    routedA = a.handlers.before_subagent_spawn(routed)
    routedB = b.handlers.before_subagent_spawn(routed)
    return Boolean(routedA && routedB)
  }), true, "both sessions install routes after the shared check settles")
  assert.deepEqual(routedA.model, ["opencode-go/muse-free:high", "opencode-go/paid-fallback:low", "openai-codex/fallback"])
  assert.deepEqual(routedB.model, ["opencode-go/muse-free:high", "opencode-go/paid-fallback:low", "openai-codex/fallback"])
  assert.equal(fetches, 2)
  assert.equal(readdirSync(join(s.stateDir, "backups")).length, 1)
  assert.match(readFileSync(s.configPath, "utf8"), /default: anthropic\/claude-opus-5-5:high/)
})

test("overlap routes only stale free preset sources when the top-level source is paid", async () => {
  const config = `modelRoles:
  default: anthropic/claude-opus-5-5:high
  sub-small: opencode-go/paid-model
modelPresets:
  stale:
    modelRoles:
      sub-small: opencode-go/stale-free:high
  ready:
    modelRoles:
      sub-small: opencode-go/muse-free
freeModelWatch:
  onEveryStart: true
`
  const s = watchSetup(config)
  const candidate = toolModel("muse-free", "Muse Free", { capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ["high"] } } })
  const html = docs({ "Muse Free": "No data training." })
  let release
  const gated = new Promise((resolve) => { release = resolve })
  let fetches = 0
  const fetchImpl = async (url) => {
    fetches++
    await gated
    return String(url).includes("/docs/") ? resp(html) : resp({ object: "list", data: [candidate] })
  }
  const a = fakePi()
  const b = fakePi()
  let secondCheckEntered
  const secondCheck = new Promise((resolve) => { secondCheckEntered = resolve })
  makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, fetchImpl, check: () => run(s, fetchImpl, NOW) })(a)
  makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW + 1000, fetchImpl, check: () => { secondCheckEntered(); return run(s, fetchImpl, NOW + 1000) } })(b)
  await a.handlers.session_start({}, ctxOf())
  assert.equal(await waitFor(() => fetches === 2), true)
  await b.handlers.session_start({}, ctxOf())
  await secondCheck
  assert.equal(fetches, 2)
  release()
  let out
  assert.equal(await waitFor(() => {
    out = b.handlers.before_subagent_spawn(spawnEvent({
      declared: "@sub-small",
      roles: { "sub-small": "opencode-go/stale-free:high, opencode-go/paid-fallback:low" },
    }))
    return Boolean(out)
  }), true)
  assert.deepEqual(out.model, ["opencode-go/muse-free:high", "opencode-go/paid-fallback:low"])
  assert.match(readFileSync(s.configPath, "utf8"), /sub-small: opencode-go\/paid-model/)
  assert.equal(fetches, 2)
})

test("a failed refresh never routes or switches from a stale saved eligible candidate", async () => {
  const s = watchSetup()
  seedState(s.stateDir, {
    checkedAt: NOW - 7 * HOUR,
    models: { "stale-free": { ...FREE("no-training", ["high"]), tools: true, deprecated: false } },
  })
  const before = readFileSync(s.configPath, "utf8")
  let release
  const gated = new Promise((resolve) => { release = resolve })
  let fetches = 0
  const fetchImpl = async () => {
    fetches++
    await gated
    throw new Error("offline")
  }
  const a = fakePi()
  const b = fakePi()
  let enterSecondCheck
  const secondCheckEntered = new Promise((resolve) => { enterSecondCheck = resolve })
  makeTestExtension({ stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, fetchImpl, check: () => run(s, fetchImpl, NOW) })(a)
  makeTestExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => NOW, fetchImpl,
    check: () => { enterSecondCheck(); return run(s, fetchImpl, NOW) },
  })(b)
  await a.handlers.session_start({}, ctxOf())
  assert.equal(await waitFor(() => fetches === 2), true)
  await b.handlers.session_start({}, ctxOf())
  await secondCheckEntered
  assert.equal(fetches, 2)
  release()
  assert.equal(await waitFor(() => state(s).lastFailure?.message === "offline"), true, "failed check settled")
  assert.equal(await waitFor(() => !existsSync(join(s.stateDir, "check.lock"))), true, "lock released")
  assert.equal(readFileSync(s.configPath, "utf8"), before)
  const stale = spawnEvent({
    declared: "@sub-small",
    roles: { "sub-small": "opencode-go/subq-savant-1.4-free:high, openai-codex/fallback" },
  })
  assert.equal(await a.handlers.before_subagent_spawn(stale), undefined)
  assert.equal(await b.handlers.before_subagent_spawn(stale), undefined)
})

// ---- attachWhenFree: attach a free model to sub-small from the paid Haiku fallback --------------------------------
const HAIKU = "anthropic/claude-haiku-5-5"
const ATTACH_CONFIG = `modelRoles:
  default: anthropic/claude-opus-5-5:high
  sub-small: ${HAIKU}
  claude-small: ${HAIKU}
task:
  agentModelOverrides:
    scout: "@sub-small, @claude-small"
    sonic: "@sub-small, @claude-small"
retry:
  fallbackChains:
    ${HAIKU}: [ openai-codex/gpt-6-luna ]
modelPresets:
  claude:
    modelRoles:
      sub-small: ${HAIKU}
freeModelWatch:
  onEveryStart: true
  allowTrains: false
  attachWhenFree: true
`
const SAFE = () => toolModel("safe-free", "Safe Free")
const TRAIN = () => toolModel("train-free", "Train Free", { ...goTraining(true) })
const ATTACH_DOCS = { "Safe Free": "No data training.", "Train Free": "Permission to train models.", "Next Free": "No data training." }
const attachFetch = (models) => fakeFetch({ models, html: docs(ATTACH_DOCS) })
const noPresetCtx = () => ({ ...ctxOf(), sessionManager: { getModelPreset: () => undefined } })
const subSmallLines = (text) => text.split("\n").filter((l) => l.includes("sub-small:")).map((l) => l.trim())
const startAttach = async (s, models, { now = NOW } = {}) => {
  const pi = fakePi()
  const ctx = noPresetCtx()
  let settled = false
  makeExtension({
    stateDir: s.stateDir, configPath: s.configPath, now: () => now,
    check: async () => {
      const r = await run(s, attachFetch(models), now)
      setTimeout(() => { settled = true }, 0)
      return r
    },
  })(pi)
  await pi.handlers.session_start({}, ctx)
  assert.equal(await waitFor(() => settled), true, "the check settled")
  await idle()
  return { pi, ctx }
}
const haikuSpawn = () => spawnEvent({ declared: "@sub-small, @claude-small", roles: { "sub-small": HAIKU, "claude-small": HAIKU } })

test("attachWhenFree is parsed like its siblings and defaults to off", () => {
  assert.equal(W.freeModelWatchSettings("").attachWhenFree, false)
  assert.equal(W.freeModelWatchSettings("freeModelWatch:\n  attachWhenFree: true\n").attachWhenFree, true)
  assert.equal(W.freeModelWatchSettings("freeModelWatch:\n  attachWhenFree: \"yes\" # x\n").attachWhenFree, true)
  assert.equal(W.freeModelWatchSettings("freeModelWatch:\n  attachWhenFree: false\n").attachWhenFree, false)
})

test("refreshSubSmall attaches a free model to a Haiku sub-small only when asked, keeping a supported effort", async () => {
  const config = ATTACH_CONFIG.replace(`  sub-small: ${HAIKU}`, `  sub-small: ${HAIKU}:high # paid`)
  const s = setup(config)
  seedState(s.stateDir, { checkedAt: NOW, models: { "safe-free": { ...FREE("no-training", ["high"]), tools: true, deprecated: false } } })
  assert.equal(W.refreshSubSmall({ ...s, now: NOW }).to, undefined)
  assert.equal(readFileSync(s.configPath, "utf8"), config)
  const r = W.refreshSubSmall({ ...s, now: NOW, attach: true })
  assert.deepEqual([r.from, r.to], [HAIKU, "safe-free"])
  assert.equal(readFileSync(s.configPath, "utf8"), config.replace(`  sub-small: ${HAIKU}:high # paid`, "  sub-small: opencode-go/safe-free:high # paid"))
  assert.equal(readFileSync(r.backup, "utf8"), config)
})

test("attach: a session start moves Haiku to the free model, Haiku stays last in its chain and overrides, presets untouched", async () => {
  const s = setup(ATTACH_CONFIG)
  const { ctx } = await startAttach(s, [TRAIN(), SAFE()])
  const text = readFileSync(s.configPath, "utf8")
  assert.deepEqual(subSmallLines(text), ["sub-small: opencode-go/safe-free", `sub-small: ${HAIKU}`])
  assert.equal(renderedChain(text, "opencode-go/safe-free"), `[ ${HAIKU} ]`)
  assert.equal(renderedOverride(text, "scout"), '"@sub-small, @claude-small"')
  assert.ok(text.includes(`  claude-small: ${HAIKU}`))
  assert.ok(ctx.notes.some(([m]) => m.includes(`sub-small switched ${HAIKU} -> safe-free`)))
})

test("attach: the hook does not remap spawns; omp's config reload applies the new model", async () => {
  const s = setup(ATTACH_CONFIG)
  const { pi, ctx } = await startAttach(s, [SAFE()])
  assert.ok(readFileSync(s.configPath, "utf8").includes("sub-small: opencode-go/safe-free"))
  assert.equal(await pi.handlers.before_subagent_spawn(haikuSpawn(), ctx), undefined)
  assert.ok(ctx.notes.some(([m]) => m.includes("omp reloads the config, so open sessions can use the new model right away")))
})

test("attach: option absent, or only a training model with allowTrains false, leaves the config byte-identical", async () => {
  for (const [config, models] of [
    [ATTACH_CONFIG.replace("  attachWhenFree: true\n", ""), [SAFE()]],
    [ATTACH_CONFIG, [TRAIN()]],
    [ATTACH_CONFIG, [toolModel("mystery-free", "Mystery Free")]],
    [ATTACH_CONFIG.replace("onEveryStart: true", "onEveryStart: true\n  autoSwitch: false"), [SAFE()]],
    [ATTACH_CONFIG.replace("task:\n", "tasks:\n"), [SAFE()]],
  ]) {
    const s = setup(config)
    const { pi } = await startAttach(s, models)
    assert.equal(readFileSync(s.configPath, "utf8"), config)
    assert.equal(await pi.handlers.before_subagent_spawn(haikuSpawn()), undefined)
  }
})

test("attach: allowTrains true attaches a training model", async () => {
  const s = setup(ATTACH_CONFIG.replace("allowTrains: false", "allowTrains: true"))
  await startAttach(s, [TRAIN()])
  assert.ok(readFileSync(s.configPath, "utf8").includes("  sub-small: opencode-go/train-free\n"))
})

test("attach: other paid top-level sub-small models are left alone", async () => {
  for (const paid of ["anthropic/claude-sonnet-5-5", "opencode-go/deepseek-v4.1-flash", "anthropic/claude-haiku-4-5"]) {
    const config = ATTACH_CONFIG.replace(`  sub-small: ${HAIKU}`, `  sub-small: ${paid}`)
    const s = setup(config)
    await startAttach(s, [SAFE()])
    // A paid opencode-go sub-small still gets the existing chain sync, so compare the roles and overrides, not every byte.
    const text = readFileSync(s.configPath, "utf8")
    assert.deepEqual(subSmallLines(text), [`sub-small: ${paid}`, `sub-small: ${HAIKU}`])
    assert.equal(renderedOverride(text, "scout"), '"@sub-small, @claude-small"')
  }
})

test("attach: a second start makes no further change and one backup", async () => {
  const s = setup(ATTACH_CONFIG)
  await startAttach(s, [SAFE()])
  const after = readFileSync(s.configPath, "utf8")
  await startAttach(s, [SAFE()], { now: NOW + HOUR })
  assert.equal(readFileSync(s.configPath, "utf8"), after)
  assert.equal(readdirSync(join(s.stateDir, "backups")).length, 1)
})

test("attach: when the attached model stops being free, Haiku still serves and a later free model is picked up", async () => {
  const s = setup(ATTACH_CONFIG)
  await startAttach(s, [SAFE()])
  const paid = model("safe-free", "Safe Free", 0.2)
  await startAttach(s, [paid], { now: NOW + 2 * HOUR })
  let text = readFileSync(s.configPath, "utf8")
  assert.equal(renderedChain(text, "opencode-go/safe-free"), `[ ${HAIKU} ]`)
  assert.equal(renderedOverride(text, "scout"), '"@claude-small"')
  await startAttach(s, [paid, toolModel("next-free", "Next Free")], { now: NOW + 4 * HOUR })
  text = readFileSync(s.configPath, "utf8")
  assert.equal(subSmallLines(text)[0], "sub-small: opencode-go/next-free")
  assert.equal(renderedChain(text, "opencode-go/next-free"), `[ ${HAIKU} ]`)
  assert.equal(renderedOverride(text, "scout"), '"@sub-small, @claude-small"')
})

test("attach with a free preset model to replace: one write and one backup, the preset follows the existing rule", () => {
  const config = ATTACH_CONFIG.replace(`      sub-small: ${HAIKU}`, "      sub-small: opencode-go/old-free")
  const s = setup(config)
  seedState(s.stateDir, { checkedAt: NOW, models: { "safe-free": { ...FREE("no-training"), tools: true, deprecated: false } } })
  const r = W.refreshSubSmall({ ...s, now: NOW, attach: true })
  assert.deepEqual([r.from, r.to], [`old-free, ${HAIKU}`, "safe-free"])
  assert.deepEqual(subSmallLines(readFileSync(s.configPath, "utf8")), ["sub-small: opencode-go/safe-free", "sub-small: opencode-go/safe-free"])
  assert.equal(readFileSync(r.backup, "utf8"), config)
})

test("attach: a preset's explicit --allow-trains or --allow-unknown choice does not stop it, and is left alone", () => {
  for (const terms of ["trains", "unknown"]) {
    for (const presets of [["picked-free"], ["old-free", "picked-free"]]) {
      const config = ATTACH_CONFIG.replace(`  claude:\n    modelRoles:\n      sub-small: ${HAIKU}\n`,
        presets.map((id, n) => `  p${n}:\n    modelRoles:\n      sub-small: opencode-go/${id}\n`).join(""))
      const s = setup(config)
      seedState(s.stateDir, {
        checkedAt: NOW,
        models: {
          "picked-free": { ...FREE(terms), tools: true, deprecated: false },
          "safe-free": { ...FREE("no-training"), tools: true, deprecated: false },
        },
        explicitSelections: { "picked-free": { terms } },
      })
      assert.equal(W.refreshSubSmall({ ...s, now: NOW, attach: true }).to, "safe-free")
      const lines = subSmallLines(readFileSync(s.configPath, "utf8"))
      assert.equal(lines[0], "sub-small: opencode-go/safe-free")
      assert.equal(lines.at(-1), "sub-small: opencode-go/picked-free")
    }
  }
})

test("attach: a hand-written chain that is not one line leaves the config byte-identical", async () => {
  for (const chain of [
    `    opencode-go/safe-free:\n      - ${HAIKU}\n`,
    `    opencode-go/safe-free: [ ${HAIKU} ] # mine\n`,
    `    "opencode-go/safe-free": [ ${HAIKU} ]\n`,
  ]) {
    const config = ATTACH_CONFIG.replace("  fallbackChains:\n", `  fallbackChains:\n${chain}`)
    const s = setup(config)
    await startAttach(s, [SAFE()])
    assert.equal(readFileSync(s.configPath, "utf8"), config)
  }
})

test("attach: chain entries not indented as the sync writes them leave the config byte-identical", async () => {
  for (const indent of ["      ", "   "]) {
    const config = ATTACH_CONFIG.replace(`\n    ${HAIKU}: [`, `\n${indent}${HAIKU}: [`)
    assert.notEqual(config, ATTACH_CONFIG)
    const s = setup(config)
    await startAttach(s, [SAFE()])
    assert.equal(readFileSync(s.configPath, "utf8"), config)
  }
})
