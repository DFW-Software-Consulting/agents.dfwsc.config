// Tests for per-slot Codex thresholds: mid (sub-work) switches first, high (sub-deep) next, the orchestrator
// last, each with its own latch. Fixture reports only; no network, no model calls.

import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { resolveSlotThresholds, slotOf } = await import(join(ompRoot, "extensions/codex-usage-switch/decide.ts"))
const { makeExtension, readAgentModelLines } = await import(join(ompRoot, "extensions/codex-usage-switch/index.ts"))
const { makeExtension: makeSlots } = await import(join(ompRoot, "extensions/session-slots/index.ts"))
const { buildRows } = await import(join(ompRoot, "extensions/session-slots/decide.ts"))
const { spawnEvent } = await import(join(ompRoot, "test/spawn-event.mjs"))

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)
const MIN = 60 * 1000
const SOL = "openai-codex/gpt-6.2-sol"
const ASTRA = "openai-codex/gpt-6.3-astra"
const LUNA = "openai-codex/gpt-5.6-luna"
const CHAINS = { [SOL]: ["anthropic/claude-sonnet-5-5"], [ASTRA]: ["anthropic/claude-opus-5-5:high"], [LUNA]: ["anthropic/claude-haiku-5-5"] }
// sub-work and sub-deep share one model on purpose: the role, not the model id, picks the slot.
const ROLES = { "sub-work": SOL, "sub-deep": SOL, "claude-work": "anthropic/claude-sonnet-5-5", "claude-deep": "anthropic/claude-opus-5-5:high", "claude-opus": "anthropic/claude-opus-5-5:max", "sub-small": LUNA, "claude-small": "anthropic/claude-haiku-5-5", default: ASTRA }
const WORK = "@sub-work, @claude-work" // what an agent file declares; spawn() turns it into the real event
const DEEP = "@sub-deep, @claude-deep"
const SMALL = "@sub-small, @claude-small"

const limit = (windowId, left) => ({
  id: `x:${windowId}`,
  scope: { windowId, shared: true },
  window: { id: windowId, durationMs: 1, resetsAt: NOW + 60 * MIN },
  amount: { used: 100 - left, limit: 100, remaining: left, unit: "percent" },
})
const report = (provider, l5, l7) => ({ provider, fetchedAt: NOW - MIN, limits: [limit("5h", l5), limit("7d", l7)] })

// A harness whose usage can change between calls.
function harness({ config, left5 = 80, left7 = 80, model = ASTRA } = {}) {
  const handlers = {}
  const notify = []
  const set = []
  const usage = { left5, left7 }
  makeExtension({
    now: () => NOW,
    readReports: async (_c, p) => [report("openai-codex", usage.left5, usage.left7), report("anthropic", 90, 90)].filter((r) => r.provider === p),
    readChains: async () => CHAINS,
    readRoles: async () => ROLES,
    readThresholds: async () => config,
  })({ on: (e, f) => (handlers[e] = f), setModel: async (m) => (set.push(`${m.provider}/${m.id}`), true), getThinkingLevel: () => "medium", setThinkingLevel() {} })
  const [provider, id] = model.split("/")
  const ctx = { model: { provider, id }, hasUI: true, ui: { notify: (m) => notify.push(m) }, isIdle: () => true, modelRegistry: { find: (p, i) => ({ provider: p, id: i }) } }
  return { handlers, notify, set, usage, ctx }
}
// A string is an agent's declared model line, sent in the real event shape; an object is a raw event.
const spawn = async (h, declared) => (await h.handlers.before_subagent_spawn(typeof declared === "string" ? spawnEvent({ declared, roles: ROLES }) : declared, h.ctx))?.model?.[0]
const SONNET = "anthropic/claude-sonnet-5-5"
const OPUS = "anthropic/claude-opus-5-5:high"

test("slotOf reads the event's modelRole, never the resolved model", () => {
  const ev = (declared, roles = ROLES) => spawnEvent({ declared, roles })
  assert.equal(slotOf(ev("@sub-work, @claude-work")), "mid")
  assert.equal(slotOf(ev("pi/sub-work:high")), "mid")
  assert.equal(slotOf(ev("@sub-deep")), "high")
  assert.equal(slotOf(ev("@sub-deep, @claude-deep")), "high")
  assert.equal(slotOf(ev("@claude-work")), "other")
  assert.equal(slotOf(ev("@sub-small, @claude-small")), "other")
  assert.equal(slotOf(spawnEvent({ perCall: SOL })), "other") // a per-call model has no role
  // sub-work and sub-deep resolve to the same model here; only modelRole tells them apart
  assert.deepEqual(ev(WORK).patterns[0], ev(DEEP).patterns[0])
  assert.notEqual(slotOf(ev(WORK)), slotOf(ev(DEEP)))
  assert.equal(slotOf({ modelRole: "sub-work", patterns: [SOL] }), "mid")
  assert.equal(slotOf({ patterns: [SOL] }), "other")
  assert.equal(slotOf(undefined), "other")
  assert.equal(slotOf({}), "other")
})

test("slotOf falls back to the alias in patterns when there is no modelRole (role not set, so the alias survives)", () => {
  assert.equal(slotOf({ patterns: ["@sub-work", "@claude-work"] }), "mid")
  assert.equal(slotOf({ patterns: ["pi/sub-work:high"] }), "mid")
  assert.equal(slotOf({ modelRole: undefined, patterns: ["@sub-deep"] }), "high")
  assert.equal(slotOf({ patterns: ["@claude-work"] }), "other")
  assert.equal(slotOf({ patterns: [] }), "other")
  // modelRole wins over a conflicting alias
  assert.equal(slotOf({ modelRole: "claude-work", patterns: ["@sub-work"] }), "other")
})

test("defaults: mid 30/20, high 25/15, orchestrator 20/10, return 5 above, other 20/10", () => {
  const { slots, warning } = resolveSlotThresholds(undefined)
  assert.equal(warning, undefined)
  const row = (s) => [slots[s].fiveHourMinLeft, slots[s].fiveHourMargin, slots[s].sevenDayMinLeft, slots[s].sevenDayMargin]
  assert.deepEqual(row("mid"), [30, 5, 20, 5])
  assert.deepEqual(row("high"), [25, 5, 15, 5])
  assert.deepEqual(row("orchestrator"), [20, 5, 10, 5])
  assert.deepEqual(row("other"), [20, 5, 10, 5])
})

test("staggered: at 28% only mid switches, at 23% mid and high, at 19% all three", async () => {
  const h = harness({ left5: 28 })
  assert.equal(await spawn(h, WORK), SONNET)
  assert.equal(await spawn(h, DEEP), undefined)
  await h.handlers.session_start({}, h.ctx)
  assert.deepEqual(h.set, [])

  const h2 = harness({ left5: 23 })
  assert.equal(await spawn(h2, WORK), SONNET)
  assert.equal(await spawn(h2, DEEP), OPUS)
  await h2.handlers.session_start({}, h2.ctx)
  assert.deepEqual(h2.set, [])

  const h3 = harness({ left5: 19 })
  assert.equal(await spawn(h3, WORK), SONNET)
  assert.equal(await spawn(h3, DEEP), OPUS)
  await h3.handlers.session_start({}, h3.ctx)
  assert.deepEqual(h3.set, ["anthropic/claude-opus-5-5"])
})

test("the 7-day window is staggered too: 18% mid only, 12% mid and high", async () => {
  const a = harness({ left7: 18 })
  assert.equal(await spawn(a, WORK), SONNET)
  assert.equal(await spawn(a, DEEP), undefined)
  const b = harness({ left7: 12 })
  assert.equal(await spawn(b, DEEP), OPUS)
})

test("same model on two roles gets different decisions", async () => {
  const h = harness({ left5: 28 })
  assert.equal(await spawn(h, "@sub-work, @claude-work"), SONNET)
  assert.equal(await spawn(h, "@sub-deep, @claude-deep"), undefined)
})

test("recovery is independent: mid returns above 35 while high stays switched until above 30", async () => {
  const h = harness({ left5: 20 })
  assert.equal(await spawn(h, WORK), SONNET)
  assert.equal(await spawn(h, DEEP), OPUS)
  h.usage.left5 = 33 // above high's trigger 25 but not its return 30? 33 > 30: high recovers; mid (return 35) stays
  assert.equal(await spawn(h, DEEP), undefined)
  assert.equal(await spawn(h, WORK), SONNET)
  h.usage.left5 = 36
  assert.equal(await spawn(h, WORK), undefined)
})

test("one slot switching does not reset another: high latched stays latched while mid recovers", async () => {
  const h = harness({ left5: 20 })
  await spawn(h, WORK)
  await spawn(h, DEEP)
  h.usage.left5 = 28 // between high's trigger (25) and return (30): high stays latched; mid (trigger 30) stays low
  assert.equal(await spawn(h, DEEP), OPUS)
  h.usage.left5 = 36 // mid recovered
  assert.equal(await spawn(h, WORK), undefined)
  h.usage.left5 = 28 // 28 <= 30: mid trips again, high (28 > 25) is still latched from before
  assert.equal(await spawn(h, DEEP), OPUS)
})

test("enabled:false: that slot is never switched ahead of time; the others still are", async () => {
  const h = harness({ left5: 5, config: { slots: { mid: { enabled: false } } } })
  assert.equal(await spawn(h, WORK), undefined)
  assert.equal(await spawn(h, DEEP), OPUS)
  const o = harness({ left5: 5, config: { slots: { orchestrator: { enabled: false } } } })
  await o.handlers.session_start({}, o.ctx)
  assert.deepEqual(o.set, [])
  assert.equal(await spawn(o, WORK), SONNET)
})

test("a Codex subagent with no known slot role keeps 20/10", async () => {
  const h = harness({ left5: 25 })
  const bare = { type: "before_subagent_spawn", patterns: [SOL, "anthropic/claude-sonnet-5-5"] } // no modelRole
  assert.equal(await spawn(h, bare), undefined)
  assert.equal(await spawn(h, "@claude-work"), undefined)
  assert.equal(await spawn(h, SMALL), undefined) // modelRole sub-small is not a slot role
  h.usage.left5 = 20
  assert.equal(await spawn(h, bare), SONNET)
  assert.equal(await spawn(h, SMALL), "anthropic/claude-haiku-5-5")
})

test("real event: a sub-work spawn at 28% switches; sub-deep does not at 28% but does at 23%", async () => {
  const h = harness({ left5: 28 })
  assert.equal(await spawn(h, WORK), SONNET)
  assert.equal(await spawn(h, DEEP), undefined)
  const g = harness({ left5: 23 })
  assert.equal(await spawn(g, DEEP), OPUS)
})

test("real event: an unknown role stays at 20/10 (no switch at 28% or 21%, switch at 20%)", async () => {
  const h = harness({ left5: 28 })
  const other = spawnEvent({ declared: SMALL, roles: ROLES })
  assert.equal(await spawn(h, other), undefined)
  h.usage.left5 = 21
  assert.equal(await spawn(h, other), undefined)
  h.usage.left5 = 20
  assert.equal(await spawn(h, other), "anthropic/claude-haiku-5-5")
})

test("real event: override and per-request model sources; a per-call model has no role", async () => {
  // task.agentModelOverrides and a request model are just other sources of the declared string: modelRole is taken
  // from the one that won, so an override of "@sub-deep, @claude-deep" is judged on the high line (25), not mid (30).
  const h = harness({ left5: 28 })
  assert.equal(await spawn(h, spawnEvent({ declared: DEEP, roles: ROLES, agent: "reviewer" })), undefined)
  assert.equal(await spawn(h, spawnEvent({ declared: WORK, roles: ROLES, agent: "reviewer" })), SONNET)
  // A concrete per-call model carries no role: it is judged at 20/10 whatever model it names.
  assert.equal(await spawn(h, spawnEvent({ perCall: SOL })), undefined)
  const g = harness({ left5: 20 })
  assert.equal(await spawn(g, spawnEvent({ perCall: SOL })), SONNET) // SOL's retry.fallbackChains target
  // sub-work is not set: its alias survives in patterns, and modelRole is the first role that is set (claude-work).
  const unset = harness({ left5: 28 })
  const ev = spawnEvent({ declared: WORK, roles: { "claude-work": SONNET } })
  assert.equal(ev.modelRole, "claude-work")
  assert.equal(await spawn(unset, ev), undefined) // slot "other" (20/10): not switched at 28%
})

test("the screen and the switch agree for every slot at 28 / 23 / 19 / 50", async () => {
  const { slots } = resolveSlotThresholds(undefined)
  const bare = (m) => m.replace(/:(off|minimal|low|medium|high|xhigh|max|auto)$/, "")
  for (const left5 of [28, 23, 19, 50]) {
    const h = harness({ left5 })
    const agentLines = { work: WORK, deep: DEEP, small: SMALL } // the agent files' model lines, as the switch sees them
    const rows = buildRows({ model: ASTRA, roles: ROLES, chains: CHAINS, agentLines, reports: [report("openai-codex", left5, 80), report("anthropic", 90, 90)], now: NOW, slotThresholds: slots })
    const cur = Object.fromEntries(rows.map((r) => [r.slot, bare(r.current)]))
    await h.handlers.session_start({}, h.ctx)
    assert.equal(cur.Orchestrator, h.set[0] ?? ASTRA, `orchestrator at ${left5}`)
    for (const [slot, declared, configured] of [["Mid", WORK, SOL], ["High", DEEP, SOL], ["Low", SMALL, LUNA]]) {
      const moved = await spawn(h, declared)
      assert.equal(cur[slot], bare(moved ?? configured), `${slot} at ${left5}`)
    }
  }
})

test("config: a slot's own keys apply to it only; top-level keys are the base for slots not set", async () => {
  const h = harness({ left5: 27, config: { slots: { high: { fiveHourTrigger: 28 } } } })
  assert.equal(await spawn(h, DEEP), OPUS)
  const g = harness({ left5: 27, config: { fiveHourTrigger: 40 } })
  assert.equal(await spawn(g, WORK), SONNET)
  assert.equal(await spawn(g, DEEP), OPUS)
  await g.handlers.session_start({}, g.ctx)
  assert.deepEqual(g.set, ["anthropic/claude-opus-5-5"])
  const { slots } = resolveSlotThresholds({ fiveHourTrigger: 40, slots: { mid: { fiveHourTrigger: 35 } } })
  assert.equal(slots.mid.fiveHourMinLeft, 35)
  assert.equal(slots.high.fiveHourMinLeft, 40)
  assert.equal(slots.other.fiveHourMinLeft, 40)
})

test("invalid slot values fall back with one warning", async () => {
  for (const raw of [
    { slots: { mid: { fiveHourTrigger: "x" } } },
    { slots: { mid: { fiveHourTrigger: 30, fiveHourReturn: 20 } } },
    { slots: { mid: "no" } },
    { slots: { mid: { enabled: "no" } } },
    { slots: "no" },
  ]) {
    const { slots, warning } = resolveSlotThresholds(raw)
    assert.equal(typeof warning, "string", JSON.stringify(raw))
    assert.equal(slots.mid.fiveHourMinLeft, 30, JSON.stringify(raw))
    assert.equal(slots.mid.enabled !== false, true)
  }
  const h = harness({ left5: 28, config: { slots: { mid: { fiveHourTrigger: "x" }, high: { sevenDayTrigger: 500 } } } })
  await spawn(h, WORK)
  await spawn(h, DEEP)
  await spawn(h, WORK)
  assert.equal(h.notify.filter((m) => /threshold|slot/i.test(m) && /invalid/i.test(m)).length, 1)
  assert.equal(await spawn(h, WORK), SONNET) // fell back to mid default 30
})

test("session-slots screen shows a partly switched state by each slot's own threshold", () => {
  const roles = { default: ASTRA, "sub-deep": SOL, "sub-work": "openai-codex/gpt-5.6-luna", "sub-small": "opencode-go/x-free" }
  const chains = { ...CHAINS, "openai-codex/gpt-5.6-luna": ["anthropic/claude-haiku-5-5"] }
  const { slots } = resolveSlotThresholds(undefined)
  const rows = buildRows({ model: ASTRA, roles, chains, reports: [report("openai-codex", 28, 80), report("anthropic", 90, 90)], now: NOW, slotThresholds: slots })
  const cur = Object.fromEntries(rows.map((r) => [r.slot, r.current]))
  assert.equal(cur.Mid, "anthropic/claude-haiku-5-5")
  assert.equal(cur.High, SOL)
  assert.equal(cur.Orchestrator, ASTRA)
})

test("an invalid top-level value falls back to each slot's staggered default, and the warning says so", () => {
  const { slots, warning } = resolveSlotThresholds({ fiveHourTrigger: 150 })
  assert.equal(slots.mid.fiveHourMinLeft, 30)
  assert.equal(slots.high.fiveHourMinLeft, 25)
  assert.equal(slots.orchestrator.fiveHourMinLeft, 20)
  assert.equal(slots.other.fiveHourMinLeft, 20)
  assert.equal(slots.mid.sevenDayMinLeft, 20) // the other window is untouched
  assert.match(warning, /5-hour/)
  assert.doesNotMatch(warning, /20% 5h, 10% 7d/)
  assert.match(warning, /each slot's own default/)
  // a valid top-level window still applies to every slot
  assert.equal(resolveSlotThresholds({ fiveHourTrigger: 40, sevenDayTrigger: 150 }).slots.mid.fiveHourMinLeft, 40)
  // a non-mapping section also leaves the staggered defaults and does not claim 20/10
  const bad = resolveSlotThresholds("nope")
  assert.equal(bad.slots.mid.fiveHourMinLeft, 30)
  assert.doesNotMatch(bad.warning, /20% 5h, 10% 7d/)
  // an invalid slot value names the value actually used
  const own = resolveSlotThresholds({ slots: { mid: { fiveHourTrigger: "x" } } })
  assert.match(own.warning, /using 5-hour trigger 30%/)
})

// The agent files this branch ships, and the same files as they are in PR #137 (Plan and orchestrator declare
// "@sub-deep, @claude-opus"; a trimmed copy of just their frontmatter lives in test/fixtures/agents-pr137, since
// that folder is not in this repo until #137 merges). SLOT_AGENTS_DIR points the real-folder test at another
// agents folder, read-only.
const AGENTS_REAL = readAgentModelLines(join(ompRoot, "agents"))
const AGENTS_137 = readAgentModelLines(join(ompRoot, "test/fixtures/agents-pr137"))
const NO_HIGH = { executor: WORK, Explore: SMALL } // agents of two slots; none declares @sub-deep
const screenCurrent = (agentLines, left5, slot) => {
  const { slots } = resolveSlotThresholds(undefined)
  const rows = buildRows({ model: ASTRA, roles: ROLES, chains: CHAINS, agentLines, reports: [report("openai-codex", left5, 80), report("anthropic", 90, 90)], now: NOW, slotThresholds: slots })
  return rows.find((r) => r.slot === slot)
}

test("the reader returns each agent's model line from the files omp loads, and undefined when it cannot read", async () => {
  const { readdirSync, readFileSync } = await import("node:fs")
  const dir = join(ompRoot, "agents")
  const files = readdirSync(dir).filter((f) => f.endsWith(".md"))
  assert.ok(files.length > 0)
  for (const f of files) {
    const raw = /^model:\s*"([^"]*)"\s*$/m.exec(readFileSync(join(dir, f), "utf8"))[1] // an independent, strict read of the same line
    assert.equal(AGENTS_REAL[f.slice(0, -3)], raw, f)
  }
  assert.equal(AGENTS_137.Plan, "@sub-deep, @claude-opus")
  assert.equal(AGENTS_137["general-purpose"], "@sub-work, @claude-work")
  assert.equal(readAgentModelLines(join(ompRoot, "test/fixtures/nope")), undefined)
})

test("High: screen and switch pick the same Claude target when no agent declares @sub-deep and in PR #137", async () => {
  for (const [label, lines, declared, expected] of [
    ["no agent declares @sub-deep: the role's fallback chain", NO_HIGH, "@sub-deep", SONNET],
    ["PR #137 (Plan and orchestrator declare @claude-opus)", AGENTS_137, AGENTS_137.Plan, "anthropic/claude-opus-5-5:max"],
  ]) {
    const h = harness({ left5: 23 })
    const moved = await spawn(h, declared)
    assert.equal(moved, expected, `switch, ${label}`)
    assert.equal(screenCurrent(lines, 23, "High").current, moved, `screen, ${label}`)
    assert.equal(screenCurrent(lines, 23, "High").backup, moved, `backup, ${label}`)
  }
})

// Reader, screen and switch on a real agents folder: for each slot, the screen's backup is the Claude model a spawn
// of the slot's agents moves to. It reads the folders as they are, so it keeps holding as agent files change
// (this branch, then PR #137 once merged); it fails if the screen's idea of a slot's agent line drifts from them.
test("real agent folders: reader, screen and switch agree for every slot", async () => {
  const { slotAgentLine } = await import(join(ompRoot, "extensions/codex-usage-switch/decide.ts"))
  const dirs = [join(ompRoot, "agents"), join(ompRoot, "test/fixtures/agents-pr137"), ...(process.env.SLOT_AGENTS_DIR ? [process.env.SLOT_AGENTS_DIR] : [])]
  for (const dir of dirs) {
    const lines = readAgentModelLines(dir)
    assert.ok(lines && Object.keys(lines).length > 0, dir)
    for (const [slot, key, role] of [["Mid", "mid", "sub-work"], ["High", "high", "sub-deep"], ["Low", "other", "sub-small"]]) {
      const names = Object.keys(lines).filter((n) => lines[n].split(",")[0].trim().replace(/^(@|pi\/)/, "") === role)
      const chosen = slotAgentLine(key, lines)
      assert.equal(chosen === undefined, names.length === 0, `${dir}: ${slot}`)
      const declared = names.length ? lines[names.find((n) => lines[n].split(",").map((p) => p.trim()).join(",") === chosen.join(","))] : `@${role}`
      for (const left5 of [28, 23, 19, 50]) {
        const moved = await spawn(harness({ left5 }), declared)
        const row = screenCurrent(lines, left5, slot)
        assert.equal(row.current, moved ?? row.configured, `${dir}: ${slot} at ${left5}`)
        if (moved) assert.equal(row.backup, moved, `${dir}: ${slot} backup at ${left5}`)
      }
    }
  }
})

test("Mid: the most common line wins, ties go to the line of the earliest agent name, no agent means the chain", () => {
  const mid = (agentLines) => screenCurrent(agentLines, 20, "Mid").current
  assert.equal(mid({ a: "@sub-work, @claude-deep", b: "@sub-work, @claude-work", c: "@sub-work, @claude-work" }), SONNET)
  assert.equal(mid({ b: "@sub-work, @claude-work", a: "@sub-work, @claude-deep" }), OPUS)
  assert.equal(mid({ a: "@sub-small, @claude-small" }), SONNET) // nobody declares @sub-work: chain of the role's model
  assert.equal(mid(undefined), SONNET)
  assert.equal(mid({ a: "@claude-deep, @sub-work" }), SONNET) // first declared role is claude-deep, not this slot's
})

test("a parent model switch at startup leaves the Orchestrator row accurate in either extension order", async () => {
  const bare = (m) => m.replace(/:(off|minimal|low|medium|high|xhigh|max|auto)$/, "")
  for (const order of ["switch-first", "screen-first"]) {
    const handlers = {}
    const confirm = []
    const tracked = []
    const ctx = { model: { provider: "openai-codex", id: "gpt-6.3-astra" }, hasUI: true, isIdle: () => true, sessionManager: { getEntries: () => [] }, ui: { notify() {}, confirm: async (t, m) => (confirm.push(m), true) }, modelRegistry: { find: (p, i) => ({ provider: p, id: i }) } }
    const pi = { on: (e, f) => (handlers[e] ??= []).push(f), setModel: async (m) => ((ctx.model = { provider: m.provider, id: m.id }), true), getThinkingLevel: () => "medium", setThinkingLevel() {} }
    const common = { now: () => NOW, readReports: async (_c, p) => [report("openai-codex", 19, 80), report("anthropic", 90, 90)].filter((r) => r.provider === p), readChains: async () => CHAINS, readRoles: async () => ROLES, readThresholds: async () => undefined }
    const install = { "switch-first": [() => makeExtension(common)(pi), () => makeSlots({ ...common, readAgentLines: async () => AGENTS_REAL, track: (p) => tracked.push(p) })(pi)], "screen-first": [() => makeSlots({ ...common, readAgentLines: async () => AGENTS_REAL, track: (p) => tracked.push(p) })(pi), () => makeExtension(common)(pi)] }[order]
    for (const f of install) f()
    for (const f of handlers.session_start) await f({}, ctx)
    await Promise.all(tracked)
    assert.equal(ctx.model.provider, "anthropic", order)
    assert.equal(confirm.length, 1, order)
    const orch = confirm[0].split("\n").find((l) => l.startsWith("Orchestrator"))
    assert.ok(orch.includes(bare(`${ctx.model.provider}/${ctx.model.id}`)), `${order}: ${orch}`)
    assert.doesNotMatch(orch, /gpt-6.3-astra  \[/, order)
  }
})
