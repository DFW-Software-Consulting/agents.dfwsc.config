// Tests for the ChatGPT/Codex guard switch (/codex-guard): off for a fixed time, then on again by itself. Covers
// the state file, both guards (our early switch and omp's own usage reserve, lifted for Codex only), the
// startup screen, and the command. Fake ctx, injected clock, state in a temp dir: no network, no model calls,
// nothing under ~/.omp or ~/.local/state.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { spawnEvent } from "./spawn-event.mjs"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const ext = (p) => import(join(ompRoot, "extensions", p))
const { readGuard, writeOff, clearOff, resolveGuardMs, defaultGuardPath } = await ext("codex-guard/state.ts")
const guardExt = await ext("codex-guard/index.ts")
const { makeExtension: makeSwitch } = await ext("codex-usage-switch/index.ts")
const { makeExtension: makeSlots } = await ext("session-slots/index.ts")
const { buildRows, formatScreen } = await ext("session-slots/decide.ts")

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0)
const MIN = 60 * 1000
const HOUR = 60 * MIN
const FIVE = 5 * HOUR
const ASTRA = "openai-codex/gpt-6.3-astra"
const CHAINS = {
  [ASTRA]: ["anthropic/claude-opus-5-5:high"],
  "openai-codex/gpt-6.2-sol": ["anthropic/claude-sonnet-5-5"],
  "openai-codex/gpt-6-luna": ["anthropic/claude-haiku-5-5"],
}
const ROLES = {
  default: ASTRA,
  "sub-deep": ASTRA,
  "sub-work": "openai-codex/gpt-6.2-sol",
  "sub-small": "openai-codex/gpt-6-luna",
  "claude-work": "anthropic/claude-sonnet-5-5",
  "claude-small": "anthropic/claude-haiku-5-5",
}
const SPAWNS = {
  mid: ["@sub-work, @claude-work", "anthropic/claude-sonnet-5-5"],
  high: ["@sub-deep", "anthropic/claude-opus-5-5:high"],
  low: ["@sub-small, @claude-small", "anthropic/claude-haiku-5-5"],
}
const dir = () => {
  const d = join(mkdtempSync(join(tmpdir(), "codex-guard-")), "omp-codex-guard")
  mkdirSync(d)
  return join(d, "state.json")
}
const clockOf = (t = T0) => ({ t, now() { return this.t } })
const limit = (c, id, left) => ({ id: `x:${id}`, scope: { windowId: id, shared: true }, window: { id, durationMs: 1, resetsAt: c.t + HOUR }, amount: { used: 100 - left, limit: 100, remaining: left, unit: "percent" } })
const reportsOf = (c, l5, l7) => [
  { provider: "openai-codex", fetchedAt: c.t - MIN, limits: [limit(c, "5h", l5), limit(c, "7d", l7)] },
  { provider: "anthropic", fetchedAt: c.t - MIN, limits: [limit(c, "7d", 90)] },
]
const usage = (c, left) => ({ left, get reports() { return reportsOf(c, this.left[0], this.left[1]) } })

// ---- state file ----

test("state: off lasts until the expiry; one ms before is off, exactly at it is on and reads as expired", () => {
  const p = dir()
  const until = writeOff(p, T0, FIVE)
  assert.equal(until, T0 + FIVE)
  assert.deepEqual(readGuard(p, T0, FIVE), { off: true, until })
  assert.equal(readGuard(p, until - 1, FIVE).off, true)
  assert.deepEqual(readGuard(p, until, FIVE), { off: false, expired: true })
  assert.equal(readGuard(p, until + HOUR, FIVE).off, false)
})

test("state: off typed twice restarts the time from the second typing; on ends it early without an expired mark", () => {
  const p = dir()
  writeOff(p, T0, FIVE)
  const second = writeOff(p, T0 + 2 * HOUR, FIVE)
  assert.equal(second, T0 + 7 * HOUR)
  assert.equal(readGuard(p, T0 + 6 * HOUR, FIVE).off, true)
  clearOff(p)
  assert.deepEqual(readGuard(p, T0 + 3 * HOUR, FIVE), { off: false })
})

test("state: missing, corrupt, non-numeric and too-far-ahead expiries all mean on", () => {
  const p = dir()
  assert.equal(readGuard(p, T0, FIVE).off, false)
  writeOff(p, T0, FIVE)
  for (const body of ["{not json", "[]", "null", '{"offUntil":"soon"}', '{"offUntil":null}', '{"offUntil":1e999}', `{"offUntil":${T0 + FIVE + 1}}`, `{"offUntil":${T0 + 30 * HOUR}}`]) {
    writeFileSync(p, body)
    assert.equal(readGuard(p, T0, FIVE).off, false, body)
  }
  writeFileSync(p, `{"offUntil":${T0 + FIVE}}`)
  assert.equal(readGuard(p, T0, FIVE).off, true) // exactly the limit is fine
  assert.equal(readGuard(p, T0, 2 * HOUR).off, false) // the configured duration is the limit
})

test("state: the write is atomic (no temp file left) and the default path is a sibling state dir, not config.yml", () => {
  const p = dir()
  writeOff(p, T0, FIVE)
  assert.equal(existsSync(`${p}.${process.pid}.tmp`), false)
  assert.equal(JSON.parse(readFileSync(p, "utf8")).offUntil, T0 + FIVE)
  assert.match(defaultGuardPath({ XDG_STATE_HOME: "/s" }), /^\/s\/omp-codex-guard\/state\.json$/)
  assert.equal(defaultGuardPath({ OMP_CODEX_GUARD_STATE: "/x/y.json" }), "/x/y.json")
})

test("duration: 5 hours by default, guardOffHours sets it, invalid values fall back to 5 with a warning", () => {
  assert.equal(resolveGuardMs(undefined).ms, FIVE)
  assert.equal(resolveGuardMs({}).warning, undefined)
  assert.equal(resolveGuardMs({ guardOffHours: 2 }).ms, 2 * HOUR)
  assert.equal(resolveGuardMs({ guardOffHours: 0.5 }).ms, 30 * MIN)
  for (const bad of [0, -1, "5", Number.NaN, Infinity, 1000, true]) {
    const r = resolveGuardMs({ guardOffHours: bad })
    assert.equal(r.ms, FIVE, String(bad))
    assert.match(r.warning, /guardOffHours/)
  }
})

// ---- guard A: the early switch (codex-usage-switch) ----

function switchHarness({ left = [80, 80], path = dir(), clock = clockOf(), thresholds, kind, model = { provider: "openai-codex", id: "gpt-6.3-astra" }, env = {} } = {}) {
  const handlers = {}
  const calls = { setModel: [], notify: [] }
  const models = {
    "anthropic/claude-opus-5-5": { provider: "anthropic", id: "claude-opus-5-5" },
    [ASTRA]: { provider: "openai-codex", id: "gpt-6.3-astra" },
  }
  const cur = { model }
  const u = usage(clock, left)
  const flags = { failReads: false }
  const pi = {
    on: (e, f) => void (handlers[e] = f),
    setModel: async (m) => (calls.setModel.push(`${m.provider}/${m.id}`), (cur.model = m), true),
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
  }
  const ctx = () => ({
    get model() { return cur.model },
    cwd: "/x",
    hasUI: true,
    ui: { notify: (m) => calls.notify.push(m) },
    isIdle: () => true,
    agent: kind ? { kind } : undefined,
    modelRegistry: { find: (p, i) => models[`${p}/${i}`] },
  })
  makeSwitch({ env, now: () => clock.now(), guardPath: path, readReports: async (_c, p) => (flags.failReads ? Promise.reject(new Error("no usage")) : u.reports.filter((r) => r.provider === p)), readChains: async () => CHAINS, readRoles: async () => ROLES, readThresholds: async () => thresholds })(pi)
  const spawn = (which) => handlers.before_subagent_spawn(spawnEvent({ declared: SPAWNS[which][0], roles: ROLES }), ctx())
  return { handlers, calls, ctx, cur, clock, path, u, flags, spawn, input: () => handlers.input({ text: "hi" }, ctx()) }
}

test("guard on (control): at 19% and 5% the parent and each subagent slot move to Claude", async () => {
  for (const left of [[19, 80], [80, 5]]) {
    const h = switchHarness({ left })
    await h.handlers.session_start({}, h.ctx())
    assert.deepEqual(h.calls.setModel, ["anthropic/claude-opus-5-5"], `parent ${left}`)
    for (const slot of ["mid", "high", "low"]) assert.deepEqual((await h.spawn(slot))?.model, [SPAWNS[slot][1]], `${slot} ${left}`)
  }
})

test("guard off: parent, mid, high and low stay on Codex at 19% and at 5%", async () => {
  for (const left of [[19, 80], [80, 5]]) {
    const h = switchHarness({ left })
    writeOff(h.path, h.clock.now(), FIVE)
    await h.handlers.session_start({}, h.ctx())
    await h.input()
    assert.deepEqual(h.calls.setModel, [], `parent ${left}`)
    for (const slot of ["mid", "high", "low"]) assert.equal(await h.spawn(slot), undefined, `${slot} ${left}`)
  }
})

test("guard off with Codex really out (0% left): the guard does not move it, so omp's request failure and chain take over", async () => {
  const h = switchHarness({ left: [0, 40] })
  writeOff(h.path, T0, FIVE)
  await h.handlers.session_start({}, h.ctx())
  assert.deepEqual(h.calls.setModel, [])
  assert.equal(await h.spawn("mid"), undefined)
})

test("guard on again at once: off, then /codex-guard on, and the next prompt applies the normal limits", async () => {
  const h = switchHarness({ left: [80, 80] })
  writeOff(h.path, T0, FIVE)
  await h.handlers.session_start({}, h.ctx())
  h.u.left = [19, 80]
  await h.input()
  assert.deepEqual(h.calls.setModel, [])
  clearOff(h.path)
  await h.input()
  assert.deepEqual(h.calls.setModel, ["anthropic/claude-opus-5-5"])
  assert.equal((await h.spawn("mid")).model[0], "anthropic/claude-sonnet-5-5")
})

test("return from Claude: turning off sends a guard-moved parent back to Codex at the next prompt, unless Codex is out", async () => {
  const h = switchHarness({ left: [19, 80] })
  await h.handlers.session_start({}, h.ctx())
  assert.deepEqual(h.calls.setModel, ["anthropic/claude-opus-5-5"])
  writeOff(h.path, T0, FIVE)
  h.u.left = [0, 80]
  await h.input()
  assert.deepEqual(h.calls.setModel, ["anthropic/claude-opus-5-5"]) // exhausted: stays on Claude
  h.u.left = [19, 80]
  await h.input()
  assert.deepEqual(h.calls.setModel, ["anthropic/claude-opus-5-5", ASTRA])
  await h.input()
  assert.equal(h.calls.setModel.length, 2)
})

test("a model JC picked by hand is never changed by turning the guard off or on", async () => {
  for (const pick of ["anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-sol"]) {
    const h = switchHarness({ left: [80, 80] })
    await h.handlers.session_start({}, h.ctx())
    const [provider, id] = [pick.split("/")[0], pick.split("/")[1]]
    h.cur.model = { provider, id }
    h.u.left = [19, 80]
    writeOff(h.path, T0, FIVE)
    await h.input()
    clearOff(h.path)
    await h.input()
    assert.deepEqual(h.calls.setModel, [], pick)
  }
})

test("expiry while a session runs: at the next prompt and spawn the limits apply, with one 'back on' notice per session", async () => {
  const h = switchHarness({ left: [19, 80] })
  writeOff(h.path, T0, FIVE)
  await h.handlers.session_start({}, h.ctx())
  h.clock.t = T0 + FIVE - 1
  await h.input()
  assert.deepEqual(h.calls.setModel, [])
  assert.equal(await h.spawn("mid"), undefined)
  h.clock.t = T0 + FIVE
  assert.equal((await h.spawn("mid")).model[0], "anthropic/claude-sonnet-5-5")
  await h.input()
  assert.deepEqual(h.calls.setModel, ["anthropic/claude-opus-5-5"])
  await h.input()
  assert.equal(h.calls.notify.filter((m) => /ChatGPT guard is back on/.test(m)).length, 1)
})

test("restart while off: a new session starts with the guard off until the stored time; one starting after it is simply on, with no notice", async () => {
  const h = switchHarness({ left: [19, 80] })
  writeOff(h.path, T0, FIVE)
  h.clock.t = T0 + 4 * HOUR
  await h.handlers.session_start({}, h.ctx())
  assert.deepEqual(h.calls.setModel, [])
  const later = switchHarness({ left: [19, 80], path: h.path, clock: clockOf(T0 + 6 * HOUR) })
  await later.handlers.session_start({}, later.ctx())
  assert.deepEqual(later.calls.setModel, ["anthropic/claude-opus-5-5"])
  assert.equal(later.calls.notify.filter((m) => /back on/.test(m)).length, 0)
})

test("corrupt or too-far-ahead expiry means on", async () => {
  for (const body of ["garbage", `{"offUntil":${T0 + 40 * HOUR}}`, '{"offUntil":"x"}']) {
    const h = switchHarness({ left: [19, 80] })
    writeFileSync(h.path, body)
    await h.handlers.session_start({}, h.ctx())
    assert.deepEqual(h.calls.setModel, ["anthropic/claude-opus-5-5"], body)
  }
})

test("a configured duration bounds the expiry; an invalid one falls back to 5 hours with one warning", async () => {
  const short = switchHarness({ left: [19, 80], thresholds: { guardOffHours: 2 } })
  writeOff(short.path, T0, 3 * HOUR) // longer than the configured 2h: implausible, so on
  await short.handlers.session_start({}, short.ctx())
  assert.deepEqual(short.calls.setModel, ["anthropic/claude-opus-5-5"])
  const bad = switchHarness({ left: [19, 80], thresholds: { guardOffHours: "lots" } })
  writeOff(bad.path, T0, FIVE)
  await bad.handlers.session_start({}, bad.ctx())
  await bad.input()
  assert.deepEqual(bad.calls.setModel, [])
  assert.equal(bad.calls.notify.filter((m) => /guardOffHours/.test(m)).length, 1)
})

test("OMP_CODEX_USAGE_SWITCH=off still registers nothing in the switch", () => {
  const handlers = {}
  makeSwitch({ env: { OMP_CODEX_USAGE_SWITCH: "off" }, guardPath: dir() })({ on: (e, f) => (handlers[e] = f) })
  assert.deepEqual(Object.keys(handlers), [])
})

// ---- guard B: omp's own usage reserve, lifted for Codex only ----

function reserveHarness({ clock = clockOf(), path = dir(), thresholds, states = {} } = {}) {
  const handlers = {}
  const cmds = {}
  const health = {
    async model(provider, opts) {
      const state = states[`${provider}/${opts?.modelId}`] ?? states[provider] ?? "reserve"
      return { state, accounts: [{ credentialId: "c", state, remainingFraction: 0.08 }] }
    },
  }
  const ctx = () => ({ hasUI: true, ui: { notify() {} }, modelRegistry: { authStorage: { health, limits: {} } } })
  guardExt.makeExtension({ now: () => clock.now(), guardPath: path, readThresholds: async () => thresholds, readReports: async () => [] })({ on: (e, f) => (handlers[e] = f), registerCommand: (n, d) => (cmds[n] = d) })
  return { health, handlers, cmds, ctx, clock, path }
}

test("B: while off, a Codex model inside omp's reserve is reported healthy; Claude, OpenCode Go and others keep the reserve", async () => {
  const h = reserveHarness()
  writeOff(h.path, T0, FIVE)
  await h.handlers.session_start({}, h.ctx())
  const r = await h.health.model("openai-codex", { modelId: "gpt-6.3-astra" })
  assert.equal(r.state, "healthy")
  assert.equal(r.accounts[0].state, "healthy")
  for (const p of ["anthropic", "opencode-go", "google"]) assert.equal((await h.health.model(p, { modelId: "m" })).state, "reserve", p)
})

test("B: Codex that is really out stays depleted, so omp falls to the chain; healthy and unknown are untouched", async () => {
  const h = reserveHarness({ states: { "openai-codex": "depleted" } })
  writeOff(h.path, T0, FIVE)
  await h.handlers.session_start({}, h.ctx())
  assert.equal((await h.health.model("openai-codex", { modelId: "x" })).state, "depleted")
  const u = reserveHarness({ states: { "openai-codex": "unknown" } })
  writeOff(u.path, T0, FIVE)
  await u.handlers.session_start({}, u.ctx())
  assert.equal((await u.health.model("openai-codex", { modelId: "x" })).state, "unknown")
})

test("B: the reserve is back the moment the guard is on: after /codex-guard on, at expiry, and for missing or corrupt state", async () => {
  const h = reserveHarness()
  await h.handlers.session_start({}, h.ctx())
  assert.equal((await h.health.model("openai-codex", { modelId: "x" })).state, "reserve")
  writeOff(h.path, T0, FIVE)
  assert.equal((await h.health.model("openai-codex", { modelId: "x" })).state, "healthy")
  h.clock.t = T0 + FIVE - 1
  assert.equal((await h.health.model("openai-codex", { modelId: "x" })).state, "healthy")
  h.clock.t = T0 + FIVE
  assert.equal((await h.health.model("openai-codex", { modelId: "x" })).state, "reserve")
  writeOff(h.path, h.clock.t, FIVE)
  clearOff(h.path)
  assert.equal((await h.health.model("openai-codex", { modelId: "x" })).state, "reserve")
  writeFileSync(h.path, "garbage")
  assert.equal((await h.health.model("openai-codex", { modelId: "x" })).state, "reserve")
})

test("B: wrapped once across session_start for parent and subagents", async () => {
  const h = reserveHarness()
  await h.handlers.session_start({}, h.ctx())
  const wrapped = h.health.model
  await h.handlers.session_start({}, h.ctx())
  assert.equal(h.health.model, wrapped)
})

// ---- startup screen ----

const reportsFor = (l5, l7) => reportsOf(clockOf(), l5, l7)
const slotRows = (over) => buildRows({ model: ASTRA, roles: { ...ROLES, "sub-deep": "anthropic/claude-opus-5-5:high" }, chains: CHAINS, reports: reportsFor(19, 80), now: T0, ...over })

test("screen: with the guard off the Codex rows show Codex (what will really run) and the header says so with the time", () => {
  const on = slotRows({})
  assert.match(on.find((r) => r.slot === "Orchestrator").current, /^anthropic\//)
  const off = slotRows({ guardOff: true })
  assert.equal(off.find((r) => r.slot === "Orchestrator").current, ASTRA)
  assert.equal(off.find((r) => r.slot === "Mid").current, "openai-codex/gpt-6.2-sol")
  const text = formatScreen(off, { guardOffUntil: T0 + FIVE })
  assert.match(text, /^ChatGPT guard: off until \d{1,2}:\d{2} (AM|PM), using it until it runs out/)
  assert.doesNotMatch(formatScreen(on), /ChatGPT guard/)
})

test("screen: with the guard off but Codex at 0% left the rows show the Claude model, as the chain will", () => {
  const rows = slotRows({ guardOff: true, reports: reportsFor(0, 80) })
  assert.match(rows.find((r) => r.slot === "Orchestrator").current, /^anthropic\//)
})

test("screen wiring: the confirm text follows the state file and matches the switch", async () => {
  for (const off of [false, true]) {
    const path = dir()
    if (off) writeOff(path, T0, FIVE)
    const confirm = []
    const handlers = {}
    const tracked = []
    const ctx = { hasUI: true, model: { provider: "openai-codex", id: "gpt-6.3-astra" }, cwd: "/x", sessionManager: { getEntries: () => [] }, ui: { confirm: async (t, m) => (confirm.push(m), true), notify() {} } }
    const c = clockOf()
    makeSlots({ env: {}, now: () => c.now(), guardPath: path, readReports: async (_c, p) => reportsFor(19, 80).filter((r) => r.provider === p), readChains: async () => CHAINS, readRoles: async () => ROLES, readThresholds: async () => undefined, readAgentLines: async () => undefined, track: (p) => tracked.push(p) })({ on: (e, f) => (handlers[e] = f) })
    await handlers.session_start({}, ctx)
    await Promise.all(tracked)
    assert.equal(/ChatGPT guard: off until/.test(confirm[0]), off)
    assert.equal(/Orchestrator\s+anthropic\//.test(confirm[0]), !off)
  }
})

// ---- the command ----

function commandHarness({ clock = clockOf(), path = dir(), thresholds, left = [80, 80], env = {} } = {}) {
  const cmds = {}
  const notes = []
  const u = usage(clock, left)
  guardExt.makeExtension({ env, now: () => clock.now(), guardPath: path, readThresholds: async () => thresholds, readReports: async (_c, p) => u.reports.filter((r) => r.provider === p) })({ on() {}, registerCommand: (n, d) => (cmds[n] = d) })
  const run = async (args) => (notes.length = 0, await cmds["codex-guard"].handler(args, { hasUI: true, ui: { notify: (m) => notes.push(m) } }), notes.join("\n"))
  return { cmds, run, clock, path, notes }
}

test("command: registers /codex-guard with a description and a handler(args, ctx)", () => {
  const h = commandHarness()
  assert.equal(typeof h.cmds["codex-guard"].handler, "function")
  assert.match(h.cmds["codex-guard"].description, /ChatGPT|Codex/)
})

test("command: off turns the guard off for 5 hours, says when it comes back, and off again restarts the time; on ends it", async () => {
  const h = commandHarness()
  const said = await h.run("off")
  assert.match(said, /off until \d{1,2}:\d{2} (AM|PM)/)
  assert.deepEqual(readGuard(h.path, T0, FIVE), { off: true, until: T0 + FIVE })
  h.clock.t = T0 + 2 * HOUR
  await h.run("  OFF ")
  assert.equal(readGuard(h.path, h.clock.t, FIVE).until, T0 + 7 * HOUR)
  assert.match(await h.run("on"), /guard: on/i)
  assert.equal(readGuard(h.path, h.clock.t, FIVE).off, false)
})

test("command: configured duration is used", async () => {
  const h = commandHarness({ thresholds: { guardOffHours: 2 } })
  await h.run("off")
  assert.equal(readGuard(h.path, T0, 2 * HOUR).until, T0 + 2 * HOUR)
})

test("command: status shows on/off, the percent left when readable, each slot's limit, and how the env switch relates", async () => {
  const h = commandHarness({ left: [64, 41] })
  const on = await h.run("")
  assert.match(on, /ChatGPT guard: on/)
  assert.match(on, /5h 64% left/)
  assert.match(on, /7d 41% left/)
  assert.match(on, /Orchestrator 20%\/10%/)
  assert.match(on, /High 25%\/15%/)
  assert.match(on, /Mid 30%\/20%/)
  assert.match(on, /Low 20%\/10%/)
  await h.run("off")
  const off = await h.run("")
  assert.match(off, /ChatGPT guard: off until \d{1,2}:\d{2} (AM|PM)/)
  assert.match(off, /OpenAI|omp's own/i)
  const unreadable = commandHarness({ left: [80, 80] })
  unreadable.cmds["codex-guard"].handler.call(null, "", { ui: { notify() {} } })
  const env = commandHarness({ env: { OMP_CODEX_USAGE_SWITCH: "off" } })
  assert.match(await env.run(""), /OMP_CODEX_USAGE_SWITCH=off/)
})

test("command: a bad argument prints usage and changes nothing", async () => {
  const h = commandHarness()
  await h.run("off")
  const before = readFileSync(h.path, "utf8")
  for (const bad of ["maybe", "off now", "5h"]) {
    assert.match(await h.run(bad), /Usage: \/codex-guard \[on\|off\]/, bad)
    assert.equal(readFileSync(h.path, "utf8"), before)
  }
})

// ---- with the merged tiers: the real config.yml roles and chains ----

function realConfig() {
  const root = {}
  const stack = [[-1, root]]
  for (const raw of readFileSync(join(ompRoot, "config.yml"), "utf8").split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue
    const indent = raw.length - raw.trimStart().length
    const m = /^([^:]+):\s*(.*)$/.exec(raw.trim())
    if (!m) continue
    while (stack.at(-1)[0] >= indent) stack.pop()
    const parent = stack.at(-1)[1]
    if (m[2] === "") (parent[m[1]] = {}), stack.push([indent, parent[m[1]]])
    else parent[m[1]] = m[2].startsWith("[") ? m[2].slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean) : m[2]
  }
  return { roles: root.modelRoles, chains: root.retry.fallbackChains }
}
const REAL = realConfig()

function realHarness({ left, path = dir(), clock = clockOf() }) {
  const handlers = {}
  const u = usage(clock, left)
  makeSwitch({ now: () => clock.now(), guardPath: path, readReports: async (_c, p) => u.reports.filter((r) => r.provider === p), readChains: async () => REAL.chains, readRoles: async () => REAL.roles, readThresholds: async () => undefined })({ on: (e, f) => (handlers[e] = f) })
  const ctx = { hasUI: true, ui: { notify() {} }, isIdle: () => true }
  return { path, clock, u, spawn: (declared) => handlers.before_subagent_spawn(spawnEvent({ declared, roles: REAL.roles }), ctx) }
}

test("real tiers: sub-deep is gpt-6.1-sol; guard off keeps it on Codex at 5%, guard on moves it to Opus, and a depleted plan reaches the chain", async () => {
  assert.match(REAL.roles["sub-deep"], /^openai-codex\/gpt-6\.1-sol/)
  const h = realHarness({ left: [80, 5] })
  assert.deepEqual((await h.spawn("@sub-deep, @claude-opus")).model, ["anthropic/claude-opus-5-5"])
  writeOff(h.path, T0, FIVE)
  assert.equal(await h.spawn("@sub-deep, @claude-opus"), undefined)
  assert.equal(await h.spawn("@sub-work, @claude-work"), undefined)
  // depleted: omp's own preflight still reports it, and the chain's first Claude entry is Opus
  const b = reserveHarness({ path: h.path, states: { "openai-codex": "depleted" } })
  await b.handlers.session_start({}, b.ctx())
  assert.equal((await b.health.model("openai-codex", { modelId: "gpt-6.1-sol" })).state, "depleted")
  assert.equal(REAL.chains["openai-codex/gpt-6.1-sol"][0], "anthropic/claude-opus-5-5")
})

// ---- both extensions wrapping the same health call ----

const { makeExtension: makeReserve } = await ext("free-model-reserve/index.ts")

for (const order of ["reserve-first", "guard-first"]) {
  test(`both wrappers (${order}): each keeps its own exemption, nothing is wrapped twice across repeated session starts`, async () => {
    const clock = clockOf()
    const path = dir()
    writeOff(path, T0, FIVE)
    let calls = 0
    const health = { async model(provider, opts) { calls++; return { state: "reserve", accounts: [{ state: "reserve" }] } } }
    const handlers = { session_start: [] }
    const pi = { on: (e, f) => handlers[e]?.push(f), registerCommand() {} }
    const install = {
      "reserve-first": [() => makeReserve({})(pi), () => guardExt.makeExtension({ now: () => clock.now(), guardPath: path, readThresholds: async () => undefined, readReports: async () => [] })(pi)],
      "guard-first": [() => guardExt.makeExtension({ now: () => clock.now(), guardPath: path, readThresholds: async () => undefined, readReports: async () => [] })(pi), () => makeReserve({})(pi)],
    }[order]
    for (const f of install) f()
    const ctx = { hasUI: true, ui: { notify() {} }, modelRegistry: { authStorage: { health, limits: {} } } }
    for (let i = 0; i < 3; i++) for (const f of handlers.session_start) await f({}, ctx)
    calls = 0
    assert.equal((await health.model("openai-codex", { modelId: "gpt-6.3-astra" })).state, "healthy")
    assert.equal(calls, 1) // one original call: no double wrapping
    assert.equal((await health.model("opencode-go", { modelId: "subq-savant-1.4-free" })).state, "healthy")
    assert.equal((await health.model("opencode-go", { modelId: "deepseek-v4.1-flash" })).state, "reserve")
    assert.equal((await health.model("anthropic", { modelId: "claude-opus-5-5" })).state, "reserve")
    clock.t = T0 + FIVE // guard expires: Codex back to reserve, free model still exempt
    assert.equal((await health.model("openai-codex", { modelId: "gpt-6.3-astra" })).state, "reserve")
    assert.equal((await health.model("opencode-go", { modelId: "subq-savant-1.4-free" })).state, "healthy")
  })
}

test("real tiers: the startup screen with the guard off keeps Codex rows on Codex, with the real roles and chains", () => {
  const rows = buildRows({ model: REAL.roles.default, roles: REAL.roles, chains: REAL.chains, reports: reportsFor(5, 80), now: T0, guardOff: true })
  const by = (s) => rows.find((r) => r.slot === s)
  assert.equal(by("Orchestrator").current, REAL.roles.default)
  assert.match(by("High").current, /^openai-codex\/gpt-6\.1-sol/)
  assert.match(by("Mid").current, /^openai-codex\/gpt-5\.6-luna/)
  assert.match(by("Low").current, /^opencode-go\//)
  assert.match(formatScreen(rows, { guardOffUntil: T0 + FIVE }), /^ChatGPT guard: off until/)
  const on = buildRows({ model: REAL.roles.default, roles: REAL.roles, chains: REAL.chains, reports: reportsFor(5, 80), now: T0 })
  assert.match(on.find((r) => r.slot === "High").current, /^anthropic\//)
})

// ---- the state file is read safely ----

import { spawnSync } from "node:child_process"
import { execFileSync } from "node:child_process"
const readInChild = (path) => {
  const code = `const { readGuard } = await import(${JSON.stringify(join(ompRoot, "extensions/codex-guard/state.ts"))}); console.log(JSON.stringify(readGuard(process.env.P, ${T0}, ${FIVE})))`
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, P: path }, timeout: 4000, encoding: "utf8", killSignal: "SIGKILL" })
  assert.equal(r.error, undefined, `the read did not finish in time: ${r.error?.message}`)
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}

test("state read: a FIFO at the state path never blocks and means on", () => {
  const p = dir()
  execFileSync("mkfifo", [p])
  assert.deepEqual(readInChild(p), { off: false })
})

test("state read: /dev/zero (a symlink), a directory and an oversized file mean on; a normal file still reads", () => {
  const p = dir()
  execFileSync("ln", ["-s", "/dev/zero", p])
  assert.deepEqual(readInChild(p), { off: false })
  const d = dir()
  execFileSync("mkdir", [d])
  assert.deepEqual(readInChild(d), { off: false })
  const big = dir()
  writeFileSync(big, `{"offUntil":${T0 + HOUR},"pad":"${"x".repeat(100000)}"}`)
  assert.deepEqual(readInChild(big), { off: false })
  const ok = dir()
  writeOff(ok, T0, FIVE)
  assert.deepEqual(readInChild(ok), { off: true, until: T0 + FIVE })
})

// ---- review follow-ups: startup order, honest wrap state, config changes, one Codex-only check ----

const startHarness = ({ model, roles = ROLES, entries = [], kind, off = true, path = dir(), clock = clockOf(), hasUI = true } = {}) => {
  const handlers = {}
  const notes = []
  const health = { async model() { return { state: "reserve", accounts: [] } } }
  guardExt.makeExtension({ now: () => clock.now(), guardPath: path, readThresholds: async () => undefined, readReports: async () => [], readRoles: async () => roles })({ on: (e, f) => (handlers[e] = f), registerCommand() {} })
  if (off) writeOff(path, clock.now(), FIVE)
  const ctx = { hasUI, model, agent: kind ? { kind } : undefined, sessionManager: { getEntries: () => entries }, ui: { notify: (m) => notes.push(m) }, modelRegistry: { authStorage: { health, limits: {} } } }
  return { start: () => handlers.session_start({}, ctx), notes, health, ctx }
}
const CLAUDE_MODEL = { provider: "anthropic", id: "claude-opus-5-5" }

test("startup: guard off and a fresh session that began on Claude while the default is Codex gets one notice and no model change", async () => {
  const h = startHarness({ model: CLAUDE_MODEL })
  await h.start()
  assert.equal(h.notes.length, 1)
  assert.match(h.notes[0], /started on anthropic\/claude-opus-5-5, not openai-codex\/gpt-6\.3-astra/)
  assert.match(h.notes[0], /If you did not choose that/)
  assert.match(h.notes[0], /--model/)
  assert.match(h.notes[0], /run \/model/)
  assert.match(h.notes[0], /Nothing was changed/)
  assert.doesNotMatch(h.notes[0], /moved it|because of/)
})

test("startup: no notice with the guard on, on a Codex model, on a resumed or subagent session, or when the default is not Codex", async () => {
  const cases = [
    { off: false, model: CLAUDE_MODEL },
    { model: { provider: "openai-codex", id: "gpt-6.3-astra" } },
    { model: CLAUDE_MODEL, entries: [{ type: "message" }] },
    { model: CLAUDE_MODEL, kind: "sub" },
    { model: CLAUDE_MODEL, roles: { ...ROLES, default: "anthropic/claude-opus-5-5" } }, // a preset
    { model: undefined },
  ]
  for (const c of cases) {
    const h = startHarness(c)
    await h.start()
    assert.equal(h.notes.length, 0, JSON.stringify(c))
  }
})

test("wrap state: off and status say omp's reserve is not lifted when health.model is missing, and lifted when the wrap is installed", async () => {
  const bare = commandHarness()
  assert.match(await bare.run("off"), /not lifted/)
  assert.match(await bare.run(""), /not lifted/)
  const h = commandHarness()
  const health = { async model() { return { state: "reserve" } } }
  const cmds = {}
  const handlers = {}
  const clock = clockOf()
  const path = dir()
  guardExt.makeExtension({ now: () => clock.now(), guardPath: path, readThresholds: async () => undefined, readReports: async () => [] })({ on: (e, f) => (handlers[e] = f), registerCommand: (n, d) => (cmds[n] = d) })
  const notes = []
  const ctx = (hasHealth) => ({ hasUI: true, ui: { notify: (m) => notes.push(m) }, modelRegistry: { authStorage: { health: hasHealth ? health : { renamed() {} }, limits: {} } } })
  await handlers.session_start({}, ctx(false))
  await cmds["codex-guard"].handler("off", ctx(false))
  assert.match(notes.at(-1), /not lifted/)
  const ok = {}
  const handlers2 = {}
  guardExt.makeExtension({ now: () => clock.now(), guardPath: path, readThresholds: async () => undefined, readReports: async () => [] })({ on: (e, f) => (handlers2[e] = f), registerCommand: (n, d) => (ok[n] = d) })
  await handlers2.session_start({}, ctx(true))
  await ok["codex-guard"].handler("off", ctx(true))
  assert.doesNotMatch(notes.at(-1), /not lifted/)
  assert.match(notes.at(-1), /using it until it runs out/)
  await ok["codex-guard"].handler("", ctx(true))
  assert.doesNotMatch(notes.at(-1), /not lifted/)
  assert.match(notes.at(-1), /Codex is used until it runs out/)
  void h
})

test("wrap state: the startup screen header says the reserve still applies when the wrap is not installed", () => {
  const rows = slotRows({ guardOff: true })
  assert.match(formatScreen(rows, { guardOffUntil: T0 + FIVE, reserveLifted: false }), /omp's own 10% reserve is not lifted/)
  assert.doesNotMatch(formatScreen(rows, { guardOffUntil: T0 + FIVE, reserveLifted: true }), /not lifted/)
})

test("config change: a running session still honours an expiry written under a longer guardOffHours", async () => {
  const cfg = { guardOffHours: 5 }
  const clock = clockOf()
  const path = dir()
  const handlers = {}
  const models = { "anthropic/claude-opus-5-5": { provider: "anthropic", id: "claude-opus-5-5" } }
  const calls = []
  const u = usage(clock, [19, 80])
  makeSwitch({ now: () => clock.now(), guardPath: path, readReports: async (_c, p) => u.reports.filter((r) => r.provider === p), readChains: async () => CHAINS, readRoles: async () => ROLES, readThresholds: async () => cfg })({ on: (e, f) => (handlers[e] = f), setModel: async (m) => (calls.push(m.id), true), getThinkingLevel: () => "medium", setThinkingLevel() {} })
  const ctx = { cwd: "/x", hasUI: true, ui: { notify() {} }, isIdle: () => true, model: { provider: "openai-codex", id: "gpt-6.3-astra" }, modelRegistry: { find: (p, i) => models[`${p}/${i}`] } }
  writeOff(path, T0, FIVE)
  await handlers.session_start({}, ctx)
  assert.deepEqual(calls, [])
  cfg.guardOffHours = 8 // edited while this session runs; another session types off under the new value
  writeOff(path, T0, 8 * HOUR)
  await handlers.input({ text: "x" }, ctx)
  assert.deepEqual(calls, [], "the longer expiry must not read as too far ahead")
  // the reserve wrap follows the same rule
  const b = reserveHarness({ path, clock, thresholds: undefined })
  const ths = { guardOffHours: 5 }
  const hh = { async model() { return { state: "reserve", accounts: [] } } }
  const hs = {}
  guardExt.makeExtension({ now: () => clock.now(), guardPath: path, readThresholds: async () => ths, readReports: async () => [] })({ on: (e, f) => (hs[e] = f), registerCommand() {} })
  await hs.session_start({}, { hasUI: true, ui: { notify() {} }, modelRegistry: { authStorage: { health: hh, limits: {} } } })
  ths.guardOffHours = 8
  assert.equal((await hh.model("openai-codex", { modelId: "x" })).state, "healthy")
  void b
})

test("one Codex-only check: guardOffResult alone keeps Claude, OpenCode Go and other providers' reserve, and only reads the state for Codex reserve", () => {
  let reads = 0
  const off = () => (reads++, true)
  const r = { state: "reserve", accounts: [{ state: "reserve" }] }
  for (const p of ["anthropic", "opencode-go", "google"]) assert.equal(guardExt.guardOffResult(p, r, off).state, "reserve", p)
  assert.equal(reads, 0)
  assert.equal(guardExt.guardOffResult("openai-codex", r, off).state, "healthy")
  assert.equal(guardExt.guardOffResult("openai-codex", { state: "depleted" }, off).state, "depleted")
  assert.equal(guardExt.guardOffResult("openai-codex", r, () => false).state, "reserve")
})

// ---- the "back on" line shows for any parent model ----

const backOn = (h) => h.calls.notify.filter((m) => /ChatGPT guard is back on/.test(m)).length

test("expiry notice: a parent on a hand-picked Claude model is told once, and its model is not changed", async () => {
  const h = switchHarness({ left: [19, 80] })
  writeOff(h.path, T0, FIVE)
  await h.handlers.session_start({}, h.ctx())
  h.cur.model = { provider: "anthropic", id: "claude-opus-5-5" } // picked by hand
  h.clock.t = T0 + FIVE
  await h.input()
  await h.input()
  assert.equal(backOn(h), 1)
  assert.deepEqual(h.calls.setModel, [])
})

test("expiry notice: a session that started on Claude with the guard off is told when it ends", async () => {
  const h = switchHarness({ left: [80, 80], model: { provider: "anthropic", id: "claude-opus-5-5" } })
  writeOff(h.path, T0, FIVE)
  await h.handlers.session_start({}, h.ctx())
  assert.equal(backOn(h), 0)
  h.clock.t = T0 + FIVE
  await h.input()
  assert.equal(backOn(h), 1)
  assert.deepEqual(h.calls.setModel, [])
})

test("expiry notice: unreadable usage does not hide it, and no notice without having seen the guard off or after /codex-guard on", async () => {
  const h = switchHarness({ left: [80, 80] })
  writeOff(h.path, T0, FIVE)
  await h.handlers.session_start({}, h.ctx())
  h.flags.failReads = true
  h.clock.t = T0 + FIVE
  await h.input()
  assert.equal(backOn(h), 1)
  const never = switchHarness({ left: [80, 80], model: { provider: "anthropic", id: "claude-opus-5-5" } })
  await never.handlers.session_start({}, never.ctx())
  await never.input()
  assert.equal(backOn(never), 0)
  const early = switchHarness({ left: [80, 80], model: { provider: "anthropic", id: "claude-opus-5-5" } })
  writeOff(early.path, T0, FIVE)
  await early.handlers.session_start({}, early.ctx())
  clearOff(early.path)
  await early.input()
  assert.equal(backOn(early), 0)
})
