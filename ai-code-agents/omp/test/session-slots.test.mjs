// Tests for the omp session-slots extension: at the start of an interactive session it shows what each of the
// four slots (orchestrator, high, mid, low) will run on now and its Claude backup, and asks for a quick
// confirm. Fixture data and a fake ctx only: no network, no model calls, nothing written.

import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const NO_GUARD = join(process.env.TMPDIR || "/tmp", "no-such-codex-guard-state", "state.json") // never exists: the guard stays on
const { buildRows, formatScreen, skipReason } = await import(join(ompRoot, "extensions/session-slots/decide.ts"))
const { makeExtension } = await import(join(ompRoot, "extensions/session-slots/index.ts"))

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)
const MIN = 60 * 1000
const ASTRA = "openai-codex/gpt-6.3-astra"
const CHAINS = {
  [ASTRA]: ["anthropic/claude-opus-5-5:high"],
  "openai-codex/gpt-5.6-luna": ["opencode-go/gpt-5.6-luna", "anthropic/claude-haiku-5-5"],
  "opencode-go/subq-savant-1.4-free": ["opencode-go/deepseek-v4.1-flash", "anthropic/claude-haiku-5-5", "openai-codex/gpt-5.6-luna"],
  "anthropic/claude-opus-5-5": [ASTRA],
}
const ROLES = {
  default: ASTRA,
  "sub-deep": "anthropic/claude-opus-5-5:high",
  "sub-work": "openai-codex/gpt-5.6-luna",
  "sub-small": "opencode-go/subq-savant-1.4-free",
}
const limit = (windowId, left) => ({
  id: `x:${windowId}`,
  scope: { windowId, shared: true },
  window: { id: windowId, durationMs: 1, resetsAt: NOW + 60 * MIN },
  amount: { used: 100 - left, limit: 100, remaining: left, unit: "percent" },
})
const report = (provider, l5, l7) => ({ provider, fetchedAt: NOW - MIN, limits: [limit("5h", l5), limit("7d", l7)] })
const FINE = [report("openai-codex", 80, 80), report("anthropic", 90, 90)]
const rowsFor = (over = {}) => buildRows({ model: ASTRA, roles: ROLES, chains: CHAINS, reports: FINE, now: NOW, ...over })
const by = (rows, slot) => rows.find((r) => r.slot === slot)

test("rows: four slots with the model each runs on and its first Claude backup", () => {
  const rows = rowsFor()
  assert.deepEqual(rows.map((r) => r.slot), ["Orchestrator", "High", "Mid", "Low"])
  assert.equal(by(rows, "Orchestrator").current, ASTRA)
  assert.equal(by(rows, "Orchestrator").backup, "anthropic/claude-opus-5-5:high")
  assert.equal(by(rows, "High").current, "anthropic/claude-opus-5-5:high")
  assert.equal(by(rows, "Mid").current, "openai-codex/gpt-5.6-luna")
  assert.equal(by(rows, "Mid").backup, "anthropic/claude-haiku-5-5")
  assert.equal(by(rows, "Low").current, "opencode-go/subq-savant-1.4-free")
  assert.equal(by(rows, "Low").backup, "anthropic/claude-haiku-5-5")
})

test("rows: the orchestrator is the session's actual model, not the default role", () => {
  const rows = rowsFor({ model: "anthropic/claude-opus-5-5" })
  assert.equal(by(rows, "Orchestrator").current, "anthropic/claude-opus-5-5")
})

test("rows: a Codex slot at or under the reserve shows its Claude model as current, with the reason", () => {
  const rows = rowsFor({ reports: [report("openai-codex", 20, 80), report("anthropic", 90, 90)] })
  const o = by(rows, "Orchestrator")
  assert.equal(o.current, "anthropic/claude-opus-5-5:high")
  assert.match(o.note, /Codex/)
  assert.match(o.note, /5h 20% left/)
  assert.equal(by(rows, "Mid").current, "anthropic/claude-haiku-5-5")
  assert.equal(by(rows, "Low").current, "opencode-go/subq-savant-1.4-free")
  assert.match(formatScreen(rows), /5h 20% left/)
})

test("rows: Codex low but Claude low too stays on Codex and says so", () => {
  const rows = rowsFor({ reports: [report("openai-codex", 5, 80), report("anthropic", 90, 4)] })
  assert.equal(by(rows, "Orchestrator").current, ASTRA)
  assert.match(by(rows, "Orchestrator").note, /Claude/)
})

test("rows: a slot whose role is unset reads 'not set' and does not throw", () => {
  const rows = rowsFor({ roles: { default: ASTRA, "sub-work": "openai-codex/gpt-5.6-luna" } })
  assert.equal(by(rows, "High").current, undefined)
  assert.match(formatScreen(rows), /High.*not set/)
  assert.equal(rowsFor({ roles: undefined }).length, 4)
})

test("rows: unreadable or missing quota shows 'usage unknown' and keeps the configured model", () => {
  for (const reports of [[], undefined]) {
    const rows = rowsFor({ reports })
    assert.equal(by(rows, "Orchestrator").current, ASTRA)
    assert.match(by(rows, "Orchestrator").note, /usage unknown/)
  }
  assert.match(formatScreen(rowsFor({ reports: [] })), /usage unknown/)
})

test("rows: a Claude slot or a model with no Claude entry in its chain shows no backup", () => {
  const rows = rowsFor({ chains: {} })
  assert.equal(by(rows, "Orchestrator").backup, undefined)
  assert.match(formatScreen(rows), /no Claude backup/)
  assert.equal(by(rowsFor(), "High").backup, undefined)
})

test("skipReason: only an interactive, fresh, parent session with the extension on prompts", () => {
  const ok = { hasUI: true, isSub: false, hasHistory: false, env: {} }
  assert.equal(skipReason(ok), undefined)
  assert.ok(skipReason({ ...ok, hasUI: false }))
  assert.ok(skipReason({ ...ok, isSub: true }))
  assert.ok(skipReason({ ...ok, hasHistory: true }))
  assert.ok(skipReason({ ...ok, env: { OMP_SESSION_SLOTS: "off" } }))
})

function harness({ hasUI = true, kind, entries = [], answer = true, noConfirm = false, throwOn, reports = FINE, env = {} } = {}) {
  const handlers = {}
  const calls = { confirm: [], notify: [], setModel: 0, stderr: [] }
  const ctx = {
    hasUI,
    agent: kind ? { kind } : undefined,
    model: { provider: "openai-codex", id: "gpt-6.3-astra" },
    cwd: "/x",
    sessionManager: { getEntries: () => entries },
    ui: { notify: (m, l) => calls.notify.push([m, l]) },
  }
  if (!noConfirm) ctx.ui.confirm = async (t, m) => (calls.confirm.push([t, m]), answer)
  const tracked = []
  makeExtension({ guardPath: NO_GUARD,
    env,
    now: () => NOW,
    readReports: async (_c, p) => {
      if (throwOn === "reports") throw new Error("boom")
      return reports.filter((r) => r.provider === p)
    },
    readChains: async () => {
      if (throwOn === "chains") throw new Error("boom")
      return CHAINS
    },
    readRoles: async () => ROLES, readAgentLines: async () => undefined,
    track: (p) => tracked.push(p),
  })({ on: (e, f) => (handlers[e] = f), setModel: () => calls.setModel++ })
  const start = async () => {
    await handlers.session_start?.({}, ctx)
    await Promise.all(tracked)
  }
  return { handlers, calls, ctx, start }
}

test("wiring: an interactive start asks one confirm that carries the four slots", async () => {
  const h = harness()
  await h.start()
  assert.equal(h.calls.confirm.length, 1)
  const text = h.calls.confirm[0].join("\n")
  for (const slot of ["Orchestrator", "High", "Mid", "Low"]) assert.match(text, new RegExp(slot))
  assert.match(text, /gpt-6.3-astra/)
  assert.equal(h.calls.setModel, 0)
})

test("wiring: accepting changes nothing and adds no notify", async () => {
  const h = harness({ answer: true })
  await h.start()
  assert.equal(h.calls.notify.length, 0)
  assert.equal(h.calls.setModel, 0)
})

test("wiring: declining changes nothing and the notify names /model and omp --preset", async () => {
  const h = harness({ answer: false })
  await h.start()
  assert.equal(h.calls.setModel, 0)
  assert.equal(h.calls.notify.length, 1)
  assert.match(h.calls.notify[0][0], /\/model/)
  assert.match(h.calls.notify[0][0], /omp --preset/)
})

test("wiring: without ui.confirm the slots go out as a notify", async () => {
  const h = harness({ noConfirm: true })
  await h.start()
  assert.equal(h.calls.confirm.length, 0)
  assert.equal(h.calls.notify.length, 1)
  assert.match(h.calls.notify[0][0], /Orchestrator/)
})

test("wiring: headless, subagent, resumed and opted-out sessions get no prompt and no notify", async () => {
  for (const opts of [{ hasUI: false }, { kind: "sub" }, { entries: [{ type: "message" }] }, { env: { OMP_SESSION_SLOTS: "off" } }]) {
    const h = harness(opts)
    await h.start()
    assert.equal(h.calls.confirm.length, 0, JSON.stringify(opts))
    assert.equal(h.calls.notify.length, 0, JSON.stringify(opts))
  }
})

test("wiring: unreadable quota or config never fails startup and still shows the slots", async () => {
  for (const throwOn of ["reports", "chains"]) {
    const h = harness({ throwOn })
    await h.start()
    assert.equal(h.calls.confirm.length, 1, throwOn)
  }
})

test("wiring: a handler that throws inside the UI is swallowed", async () => {
  const h = harness()
  h.ctx.ui.confirm = async () => {
    throw new Error("ui gone")
  }
  await h.start()
})

test("wiring: the extension never writes config.yml (no fs write API is imported)", async () => {
  const { readFileSync } = await import("node:fs")
  for (const f of ["decide.ts", "index.ts"]) {
    const src = readFileSync(join(ompRoot, "extensions/session-slots", f), "utf8")
    assert.doesNotMatch(src, /writeFile|appendFile|renameSync|copyFile|unlinkSync/)
  }
})

test("wiring: OMP_SESSION_SLOTS=off registers nothing", () => {
  const handlers = {}
  makeExtension({ guardPath: NO_GUARD, env: { OMP_SESSION_SLOTS: "off" } })({ on: (e, f) => (handlers[e] = f) })
  assert.deepEqual(Object.keys(handlers), [])
})

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms))

test("wiring: session_start returns at once while usage reads are still pending, and the screen appears when they land", async () => {
  const handlers = {}
  const confirm = []
  const gates = []
  const pending = (value) => new Promise((resolve) => gates.push(() => resolve(value)))
  const tracked = []
  const ctx = { hasUI: true, model: { provider: "openai-codex", id: "gpt-6.3-astra" }, sessionManager: { getEntries: () => [] }, ui: { confirm: async (t, m) => (confirm.push(m), true), notify() {} } }
  makeExtension({ guardPath: NO_GUARD, env: {}, now: () => NOW, readReports: (_c, p) => pending(FINE.filter((r) => r.provider === p)), readChains: () => pending(CHAINS), readRoles: () => pending(ROLES), readThresholds: () => pending(undefined), readAgentLines: () => pending(undefined), track: (p) => tracked.push(p) })({ on: (e, f) => (handlers[e] = f) })
  const done = await Promise.race([Promise.resolve(handlers.session_start({}, ctx)).then(() => "returned"), settle(200).then(() => "held")])
  assert.equal(done, "returned")
  assert.equal(confirm.length, 0)
  for (const open of gates) open()
  await Promise.all(tracked)
  assert.equal(confirm.length, 1)
})

test("wiring: reads run in parallel, not one after another", async () => {
  const handlers = {}
  let inFlight = 0
  let peak = 0
  const slow = (value) => async () => {
    inFlight++
    peak = Math.max(peak, inFlight)
    await settle(20)
    inFlight--
    return value
  }
  const tracked = []
  const ctx = { hasUI: true, model: { provider: "openai-codex", id: "gpt-6.3-astra" }, sessionManager: { getEntries: () => [] }, ui: { confirm: async () => true, notify() {} } }
  makeExtension({ guardPath: NO_GUARD, env: {}, now: () => NOW, readReports: async (_c, p) => slow(FINE.filter((r) => r.provider === p))(), readChains: slow(CHAINS), readRoles: slow(ROLES), readThresholds: slow(undefined), readAgentLines: slow(undefined), track: (p) => tracked.push(p) })({ on: (e, f) => (handlers[e] = f) })
  await handlers.session_start({}, ctx)
  await Promise.all(tracked)
  assert.ok(peak >= 4, `peak concurrency ${peak}`)
})

test("wiring: nothing is shown when the session has moved on before the reads land", async () => {
  const entries = []
  let release
  const gate = new Promise((r) => (release = r))
  const handlers = {}
  const confirm = []
  const tracked = []
  const ctx = { hasUI: true, model: { provider: "openai-codex", id: "gpt-6.3-astra" }, sessionManager: { getEntries: () => entries }, ui: { confirm: async (t, m) => (confirm.push(m), true), notify() {} } }
  makeExtension({ guardPath: NO_GUARD, env: {}, now: () => NOW, readReports: async (_c, p) => (await gate, FINE.filter((r) => r.provider === p)), readChains: async () => CHAINS, readRoles: async () => ROLES, readAgentLines: async () => undefined, track: (p) => tracked.push(p) })({ on: (e, f) => (handlers[e] = f) })
  await handlers.session_start({}, ctx)
  entries.push({ type: "message" }) // the user has already typed
  release()
  await Promise.all(tracked)
  assert.equal(confirm.length, 0)
})
