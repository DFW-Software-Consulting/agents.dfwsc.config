// Tests for per-slot Codex thresholds: mid (sub-work) switches first, high (sub-deep) next, the orchestrator
// last, each with its own latch. Fixture reports only; no network, no model calls.

import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { resolveSlotThresholds, slotOf } = await import(join(ompRoot, "extensions/codex-usage-switch/decide.ts"))
const { makeExtension } = await import(join(ompRoot, "extensions/codex-usage-switch/index.ts"))
const { buildRows } = await import(join(ompRoot, "extensions/session-slots/decide.ts"))

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)
const MIN = 60 * 1000
const SOL = "openai-codex/gpt-6.2-sol"
const ASTRA = "openai-codex/gpt-6.3-astra"
const CHAINS = { [SOL]: ["anthropic/claude-sonnet-5-5"], [ASTRA]: ["anthropic/claude-opus-5-5:high"] }
// sub-work and sub-deep share one model on purpose: the role, not the model id, picks the slot.
const ROLES = { "sub-work": SOL, "sub-deep": SOL, "claude-work": "anthropic/claude-sonnet-5-5", "claude-deep": "anthropic/claude-opus-5-5:high", default: ASTRA }
const WORK = ["@sub-work", "@claude-work"]
const DEEP = ["@sub-deep", "@claude-deep"]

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
const spawn = async (h, patterns) => (await h.handlers.before_subagent_spawn({ patterns }, h.ctx))?.model?.[0]
const SONNET = "anthropic/claude-sonnet-5-5"
const OPUS = "anthropic/claude-opus-5-5:high"

test("slotOf reads the declared role of the first pattern, not the model", () => {
  assert.equal(slotOf(["@sub-work", "@claude-work"]), "mid")
  assert.equal(slotOf(["pi/sub-work:high"]), "mid")
  assert.equal(slotOf(["@sub-work, @claude-work"]), "mid")
  assert.equal(slotOf(["@sub-deep"]), "high")
  assert.equal(slotOf([SOL]), "other")
  assert.equal(slotOf(["@claude-work"]), "other")
  assert.equal(slotOf([]), "other")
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
  assert.equal(await spawn(h, ["@sub-work"].concat(["@claude-work"])), SONNET)
  assert.equal(await spawn(h, ["@sub-deep", "@claude-deep"]), undefined)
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
  assert.equal(await spawn(h, [SOL, "anthropic/claude-sonnet-5-5"]), undefined)
  assert.equal(await spawn(h, ["@claude-work"]), undefined)
  h.usage.left5 = 20
  assert.equal(await spawn(h, [SOL, "anthropic/claude-sonnet-5-5"]), SONNET)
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
