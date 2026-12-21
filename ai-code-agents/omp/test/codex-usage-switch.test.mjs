// Tests for the omp codex-usage-switch extension: ChatGPT/Codex stays the default and work moves to
// Claude at <=20% left in the 5-hour window or <=10% left in the 7-day window. Fixture reports only;
// no network, no model calls.

import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const NO_GUARD = join(process.env.TMPDIR || "/tmp", "no-such-codex-guard-state", "state.json") // never exists: the guard stays on
const { assessCodex, assessClaude, chainTarget, expandPatterns, newState, step, subagentChoice, resolveThresholds, THRESHOLDS } = await import(join(ompRoot, "extensions/codex-usage-switch/decide.ts"))
const { makeExtension } = await import(join(ompRoot, "extensions/codex-usage-switch/index.ts"))

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)
const MIN = 60 * 1000
const CHAINS = {
  "openai-codex/gpt-6.3-astra": ["opencode-go/x", "anthropic/claude-opus-5-5:high"],
  "openai-codex/gpt-6.2-sol": ["anthropic/claude-sonnet-5-5"],
}
const ROLES = {
  "sub-work": "openai-codex/gpt-6.2-sol",
  "claude-work": "anthropic/claude-sonnet-5-5",
  "sub-deep": "openai-codex/gpt-6.1-sol:high",
  "sub-small": "openai-codex/gpt-6-luna",
  "claude-small": "anthropic/claude-haiku-5-5",
  "claude-deep": "anthropic/claude-opus-5-5:high",
  "claude-opus": "anthropic/claude-opus-5-5",
  free: "opencode-go/deepseek-v4.1-flash",
  alias: "@sub-work",
}
const ASTRA = "openai-codex/gpt-6.3-astra"
const OPUS = "anthropic/claude-opus-5-5:high"

const limit = (windowId, left, over = {}) => ({
  id: `x:${windowId}`,
  scope: { windowId, shared: true },
  window: { id: windowId, durationMs: windowId === "5h" ? 18e6 : 604.8e6, resetsAt: NOW + 60 * MIN },
  amount: { used: 100 - left, limit: 100, remaining: left, usedFraction: (100 - left) / 100, remainingFraction: left / 100, unit: "percent" },
  ...over,
})
const codex = (left5, left7, over = {}) => ({
  provider: "openai-codex",
  fetchedAt: NOW - MIN,
  limits: [...(left5 === undefined ? [] : [limit("5h", left5)]), ...(left7 === undefined ? [] : [limit("7d", left7)])],
  ...over,
})
const claude = (left7 = 90, over = {}) => ({
  provider: "anthropic",
  fetchedAt: NOW - MIN,
  limits: [limit("7d", left7), limit("7d", 100, { scope: { windowId: "7d", tier: "fable" } })],
  ...over,
})
const run = (state, model, reports, now = NOW, chain = CHAINS[model]) => step(state, { model, reports, chain, now })

test("thresholds are 20 for the 5-hour window, 10 for the 7-day window, margin 5", () => {
  assert.deepEqual({ ...THRESHOLDS }, { fiveHourMinLeft: 20, sevenDayMinLeft: 10, margin: 5, claudeMinLeft: 10, maxAgeMs: 30 * MIN })
})

test("5h: 21% left is fine, 20% left is low", () => {
  assert.equal(assessCodex([codex(21, 50)], NOW).state, "ok")
  assert.equal(assessCodex([codex(20, 50)], NOW).state, "low")
  assert.match(assessCodex([codex(20, 50)], NOW).detail, /5h 20% left/)
})

test("7d: 11% left is fine, 10% left is low", () => {
  assert.equal(assessCodex([codex(50, 11)], NOW).state, "ok")
  assert.equal(assessCodex([codex(50, 10)], NOW).state, "low")
  assert.match(assessCodex([codex(50, 10)], NOW).detail, /7d 10% left/)
})

test("the two windows are independent: 15% left on 7d is fine at 25% 5h, 25% on 5h is fine at 15% 7d", () => {
  assert.equal(assessCodex([codex(25, 15)], NOW).state, "ok")
})

test("both low reports both", () => {
  const a = assessCodex([codex(5, 3)], NOW)
  assert.equal(a.state, "low")
  assert.match(a.detail, /5h 5% left/)
  assert.match(a.detail, /7d 3% left/)
})

test("unknown: no reports, no limits, stale report, one window missing and the other fine, reset passed", () => {
  assert.equal(assessCodex([], NOW).state, "unknown")
  assert.equal(assessCodex([codex(undefined, undefined)], NOW).state, "unknown")
  assert.equal(assessCodex([codex(5, 5, { fetchedAt: NOW - 31 * MIN })], NOW).state, "unknown")
  assert.equal(assessCodex([codex(50, undefined)], NOW).state, "unknown")
  assert.equal(assessCodex([codex(undefined, 50)], NOW).state, "unknown")
  const passed = codex(5, 50)
  passed.limits[0].window.resetsAt = NOW - 1
  assert.equal(assessCodex([passed], NOW).state, "unknown")
  assert.equal(assessCodex(undefined, NOW).state, "unknown")
  assert.equal(assessCodex([{ provider: "openai-codex", limits: "bad" }], NOW).state, "unknown")
})

test("one window known low is enough even when the other is unknown", () => {
  assert.equal(assessCodex([codex(10, undefined)], NOW).state, "low")
})

test("with two accounts, low only when every account is low", () => {
  assert.equal(assessCodex([codex(5, 50), codex(80, 80)], NOW).state, "ok")
  assert.equal(assessCodex([codex(5, 50), codex(10, 80)], NOW).state, "low")
})

test("claude low: any shared window at 10% left or less; the fable tier row is ignored", () => {
  assert.equal(assessClaude([claude(11)], NOW).state, "ok")
  assert.equal(assessClaude([claude(10)], NOW).state, "low")
  const fableLow = claude(90)
  fableLow.limits[1] = limit("7d", 1, { scope: { windowId: "7d", tier: "fable" } })
  assert.equal(assessClaude([fableLow], NOW).state, "ok")
  assert.equal(assessClaude([], NOW).state, "unknown")
  assert.equal(assessClaude([claude(5, { fetchedAt: NOW - 40 * MIN })], NOW).state, "unknown")
})

test("chainTarget takes the first anthropic entry of the configured chain and keeps its thinking level", () => {
  assert.deepEqual(chainTarget(CHAINS, ASTRA), { selector: OPUS, provider: "anthropic", id: "claude-opus-5-5", thinking: "high" })
  assert.deepEqual(chainTarget(CHAINS, "openai-codex/gpt-6.2-sol"), { selector: "anthropic/claude-sonnet-5-5", provider: "anthropic", id: "claude-sonnet-5-5", thinking: undefined })
  assert.equal(chainTarget(CHAINS, "openai-codex/other"), undefined)
  assert.equal(chainTarget({ [ASTRA]: ["opencode-go/x", "openrouter/y"] }, ASTRA), undefined)
  assert.equal(chainTarget(undefined, ASTRA), undefined)
  assert.equal(chainTarget({ [ASTRA]: "anthropic/z" }, ASTRA), undefined)
})

test("first check on Codex with usage fine: nothing happens", () => {
  const { action } = run(newState(), ASTRA, [codex(80, 80), claude()])
  assert.equal(action.type, "none")
})

test("Codex low: switch to the Claude target of the chain with one line", () => {
  const { action } = run(newState(), ASTRA, [codex(20, 80), claude()])
  assert.equal(action.type, "switch")
  assert.equal(action.target.selector, OPUS)
  assert.match(action.line, /codex-usage-switch/)
  assert.match(action.line, /5h 20% left/)
  assert.match(action.line, /claude-opus-5-5/)
  assert.equal(action.line.includes("\n"), false)
})

test("the 7-day threshold switches too, 11% left does not", () => {
  assert.equal(run(newState(), ASTRA, [codex(80, 10), claude()]).action.type, "switch")
  assert.equal(run(newState(), ASTRA, [codex(80, 11), claude()]).action.type, "none")
})

test("unknown usage keeps the current model", () => {
  assert.equal(run(newState(), ASTRA, []).action.type, "none")
  assert.equal(run(newState(), ASTRA, [codex(5, 5, { fetchedAt: NOW - 99 * MIN }), claude()]).action.type, "none")
})

test("Codex low but Claude low as well: stay on Codex and say so once", () => {
  const first = run(newState(), ASTRA, [codex(5, 80), claude(4)])
  assert.equal(first.action.type, "say")
  assert.match(first.action.line, /Claude is also low/)
  assert.match(first.action.line, /staying on Codex/)
  const second = run(first.state, ASTRA, [codex(5, 80), claude(4)])
  assert.equal(second.action.type, "none")
})

test("Codex low and no Claude usage report (no subscription login): never switch", () => {
  assert.equal(run(newState(), ASTRA, [codex(5, 80)]).action.type, "none")
  assert.equal(run(newState(), ASTRA, [codex(5, 80), { provider: "anthropic", fetchedAt: NOW, limits: [] }]).action.type, "none")
})

test("Codex low, but the model has no Claude target in its chain: stay, say once", () => {
  const r = run(newState(), "openai-codex/gpt-6.1-terra", [codex(5, 80), claude()], NOW, undefined)
  assert.equal(r.action.type, "say")
  assert.match(r.action.line, /no Claude fallback/)
  assert.equal(run(r.state, "openai-codex/gpt-6.1-terra", [codex(5, 80), claude()], NOW, undefined).action.type, "none")
})

test("switched; Codex recovered past the margin: switch back with one line", () => {
  let r = run(newState(), ASTRA, [codex(20, 80), claude()])
  r = run(applySwitch(r).state, "anthropic/claude-opus-5-5", [codex(26, 80), claude()])
  assert.equal(r.action.type, "back")
  assert.equal(r.action.to, ASTRA)
  assert.match(r.action.line, /back to/)
})

function applySwitch(r) {
  // the wiring reports the model it set; mimic that
  return { ...r, state: { ...r.state, lastModel: "anthropic/claude-opus-5-5" } }
}

test("no flapping at the boundary: 21..25% stays on Claude, 26% goes back, 21% afterwards stays on Codex, 20% switches again", () => {
  let r = run(newState(), ASTRA, [codex(20, 80), claude()])
  assert.equal(r.action.type, "switch")
  r = applySwitch(r)
  for (const left of [21, 22, 25]) {
    r = run(r.state, "anthropic/claude-opus-5-5", [codex(left, 80), claude()])
    assert.equal(r.action.type, "none", `left ${left}`)
  }
  r = run(r.state, "anthropic/claude-opus-5-5", [codex(26, 80), claude()])
  assert.equal(r.action.type, "back")
  r = { ...r, state: { ...r.state, lastModel: ASTRA } }
  r = run(r.state, ASTRA, [codex(21, 80), claude()])
  assert.equal(r.action.type, "none")
  r = run(r.state, ASTRA, [codex(20, 80), claude()])
  assert.equal(r.action.type, "switch")
})

test("the 7-day margin is 5 as well: 15% left stays on Claude, 16% goes back", () => {
  let r = applySwitch(run(newState(), ASTRA, [codex(80, 10), claude()]))
  assert.equal(run(r.state, "anthropic/claude-opus-5-5", [codex(80, 15), claude()]).action.type, "none")
  assert.equal(run(r.state, "anthropic/claude-opus-5-5", [codex(80, 16), claude()]).action.type, "back")
})

test("switched; usage unknown: stay on Claude", () => {
  const r = applySwitch(run(newState(), ASTRA, [codex(5, 80), claude()]))
  assert.equal(run(r.state, "anthropic/claude-opus-5-5", []).action.type, "none")
})

test("manual pick: a model change the extension did not make is respected for the session", () => {
  let r = run(newState(), "anthropic/claude-sonnet-5-5", [codex(80, 80), claude()])
  assert.equal(r.action.type, "none")
  r = run(r.state, ASTRA, [codex(80, 80), claude()]) // user picked Codex by hand
  assert.equal(r.state.manual, true)
  const low = run(r.state, ASTRA, [codex(5, 80), claude()])
  assert.equal(low.action.type, "say")
  assert.match(low.action.line, /you picked/)
  assert.equal(run(low.state, ASTRA, [codex(5, 80), claude()]).action.type, "none")
})

test("manual pick while switched: the user returning to Codex by hand is not undone", () => {
  let r = applySwitch(run(newState(), ASTRA, [codex(5, 80), claude()]))
  r = run(r.state, ASTRA, [codex(5, 80), claude()]) // back on Codex by the user's hand
  assert.equal(r.state.manual, true)
  assert.notEqual(r.action.type, "switch")
})

test("a non-Codex model never triggers anything", () => {
  assert.equal(run(newState(), "anthropic/claude-sonnet-5-5", [codex(1, 1), claude()]).action.type, "none")
})

// ---- wiring ----

function harness({ reports = [codex(80, 80), claude()], chains = CHAINS, model = { provider: "openai-codex", id: "gpt-6.3-astra" }, idle = true, kind, throwOn } = {}) {
  const handlers = {}
  const calls = { setModel: [], notify: [], thinking: [] }
  const models = {
    "anthropic/claude-opus-5-5": { provider: "anthropic", id: "claude-opus-5-5" },
    "anthropic/claude-sonnet-5-5": { provider: "anthropic", id: "claude-sonnet-5-5" },
    "openai-codex/gpt-6.3-astra": { provider: "openai-codex", id: "gpt-6.3-astra" },
  }
  const cur = { model }
  const pi = {
    on: (event, fn) => void (handlers[event] = fn),
    setModel: async (m) => (calls.setModel.push(`${m.provider}/${m.id}`), (cur.model = m), true),
    getThinkingLevel: () => "medium",
    setThinkingLevel: (l) => calls.thinking.push(l),
  }
  const ctx = () => ({
    get model() {
      return cur.model
    },
    cwd: "/x",
    hasUI: true,
    ui: { notify: (m, l) => calls.notify.push([m, l]) },
    isIdle: () => idle,
    agent: kind ? { kind } : undefined,
    modelRegistry: { find: (p, i) => models[`${p}/${i}`] },
  })
  makeExtension({ guardPath: NO_GUARD,
    now: () => NOW,
    readReports: async (_ctx, provider) => {
      if (throwOn === "reports") throw new Error("boom")
      return reports.filter((r) => r.provider === provider)
    },
    readChains: async () => chains,
    readRoles: async () => ROLES,
  })(pi)
  return { handlers, calls, ctx, cur, pi }
}

test("wiring: session_start already checks (low at start switches); with usage fine it only records the model", async () => {
  const start = harness({ reports: [codex(10, 80), claude()] })
  await start.handlers.session_start({}, start.ctx())
  assert.deepEqual(start.calls.setModel, ["anthropic/claude-opus-5-5"])
  const fine = harness({ reports: [codex(80, 80), claude()] })
  await fine.handlers.session_start({}, fine.ctx())
  assert.deepEqual(fine.calls.setModel, [])
})

test("wiring: the next prompt (input) switches and shows one line", async () => {
  const reports = [codex(80, 80), claude()]
  const h = harness({ reports })
  await h.handlers.session_start({}, h.ctx())
  assert.deepEqual(h.calls.setModel, [])
  reports[0] = codex(10, 80)
  assert.equal(await h.handlers.input({ text: "hi", source: "interactive" }, h.ctx()), undefined)
  assert.deepEqual(h.calls.setModel, ["anthropic/claude-opus-5-5"])
  assert.deepEqual(h.calls.thinking, ["high"])
  assert.equal(h.calls.notify.length, 1)
  assert.match(h.calls.notify[0][0], /claude-opus-5-5/)
})

test("wiring: a second prompt on Claude does not repeat the line; recovery switches back with its own line and restores thinking", async () => {
  const reports = [codex(80, 80), claude()]
  const h = harness({ reports })
  await h.handlers.session_start({}, h.ctx())
  reports[0] = codex(10, 80)
  await h.handlers.input({ text: "a" }, h.ctx())
  await h.handlers.input({ text: "b" }, h.ctx())
  assert.equal(h.calls.notify.length, 1)
  reports[0] = codex(40, 80)
  await h.handlers.input({ text: "c" }, h.ctx())
  assert.deepEqual(h.calls.setModel, ["anthropic/claude-opus-5-5", "openai-codex/gpt-6.3-astra"])
  assert.equal(h.calls.notify.length, 2)
  assert.deepEqual(h.calls.thinking, ["high", "medium"])
})

test("wiring: not idle (queued while streaming) and subagent contexts do nothing", async () => {
  const busy = harness({ reports: [codex(1, 1), claude()], idle: false })
  await busy.handlers.session_start({}, busy.ctx())
  await busy.handlers.input({ text: "x" }, busy.ctx())
  assert.deepEqual(busy.calls.setModel, [])
  const sub = harness({ reports: [codex(1, 1), claude()], kind: "sub" })
  await sub.handlers.session_start({}, sub.ctx())
  await sub.handlers.input({ text: "x" }, sub.ctx())
  assert.deepEqual(sub.calls.setModel, [])
})

test("wiring: a failing usage read is silent and the prompt goes through", async () => {
  const h = harness({ throwOn: "reports" })
  await h.handlers.session_start({}, h.ctx())
  assert.equal(await h.handlers.input({ text: "x" }, h.ctx()), undefined)
  assert.deepEqual(h.calls.setModel, [])
  assert.deepEqual(h.calls.notify, [])
})

test("wiring: setModel failing (no key) is silent and the state stays on Codex", async () => {
  const reports = [codex(80, 80), claude()]
  const h = harness({ reports })
  reports[0] = codex(1, 1)
  h.pi.setModel = async () => {
    throw new Error("No API key")
  }
  await h.handlers.session_start({}, h.ctx())
  assert.equal(await h.handlers.input({ text: "x" }, h.ctx()), undefined)
  assert.deepEqual(h.calls.notify, [])
})

test("wiring: a model the user picks between prompts is respected, with one line when it clashes", async () => {
  const h = harness({ reports: [codex(1, 1), claude()], model: { provider: "anthropic", id: "claude-sonnet-5-5" } })
  await h.handlers.session_start({}, h.ctx())
  h.cur.model = { provider: "openai-codex", id: "gpt-6.3-astra" } // /model by hand
  await h.handlers.input({ text: "x" }, h.ctx())
  await h.handlers.input({ text: "y" }, h.ctx())
  assert.deepEqual(h.calls.setModel, [])
  assert.equal(h.calls.notify.length, 1)
  assert.match(h.calls.notify[0][0], /you picked/)
})

test("wiring: the subagent hook swaps a Codex model for the chain's Claude target while Codex is low, and leaves other models alone", async () => {
  const h = harness({ reports: [codex(10, 80), claude()], idle: false }) // busy parent: no parent switch, subagents still routed
  await h.handlers.session_start({}, h.ctx())
  const out = await h.handlers.before_subagent_spawn({ patterns: ["openai-codex/gpt-6.3-astra:high"] }, h.ctx())
  assert.deepEqual(out.model, [OPUS])
  assert.match(out.note, /Codex/)
  assert.equal(h.calls.notify.length, 1)
  await h.handlers.before_subagent_spawn({ patterns: ["openai-codex/gpt-6.3-astra"] }, h.ctx())
  assert.equal(h.calls.notify.length, 1)
  assert.equal(await h.handlers.before_subagent_spawn({ patterns: ["anthropic/claude-sonnet-5-5"] }, h.ctx()), undefined)
})

const choose = (patterns, reports, chains = CHAINS) => subagentChoice(newState(), { patterns, roles: ROLES, reports, chains, now: NOW })

test("expandPatterns resolves @role, pi/role and nested roles to selectors in order", () => {
  assert.deepEqual(expandPatterns(["@sub-work", "@claude-work"], ROLES), ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"])
  assert.deepEqual(expandPatterns(["pi/alias:high"], ROLES), ["openai-codex/gpt-6.2-sol:high"])
  assert.deepEqual(expandPatterns(["@missing", "anthropic/x"], ROLES), ["@missing", "anthropic/x"])
  assert.deepEqual(expandPatterns(["@loop"], { loop: "@loop" }), ["@loop"])
})

test("role worker (@sub-work, @claude-work): 5h 20% moves to the agent's own next role, 21% stays", () => {
  const low = choose(["@sub-work", "@claude-work"], [codex(20, 80), claude()])
  assert.equal(low.target.selector, "anthropic/claude-sonnet-5-5")
  assert.equal(low.source, "agent role")
  assert.match(low.line, /agent role/)
  assert.equal(choose(["@sub-work", "@claude-work"], [codex(21, 80), claude()]).target, undefined)
})

test("role worker: 7d 10% moves, 11% stays", () => {
  assert.equal(choose(["@sub-work", "@claude-work"], [codex(80, 10), claude()]).target.selector, "anthropic/claude-sonnet-5-5")
  assert.equal(choose(["@sub-work", "@claude-work"], [codex(80, 11), claude()]).target, undefined)
})

test("role worker with no Claude role of its own uses the model's fallback chain and says so", () => {
  const r = choose(["@sub-work"], [codex(20, 80), claude()])
  assert.equal(r.target.selector, "anthropic/claude-sonnet-5-5")
  assert.equal(r.source, "fallback chain")
  assert.match(r.line, /fallback chain/)
})

test("the agent's own role keeps its thinking suffix", () => {
  const roles = { ...ROLES, w: "openai-codex/gpt-6.2-sol", d: "anthropic/claude-opus-5-5:high" }
  const r = subagentChoice(newState(), { patterns: ["@w", "@d"], roles, reports: [codex(5, 80), claude()], chains: CHAINS, now: NOW })
  assert.equal(r.target.selector, "anthropic/claude-opus-5-5:high")
})

test("roles that resolve to anthropic or opencode-go are never touched; Claude low or unknown usage keeps Codex", () => {
  const low = [codex(1, 1), claude()]
  assert.equal(choose(["@claude-work"], low).target, undefined)
  assert.equal(choose(["@free", "@sub-work"], low).target, undefined)
  assert.equal(choose(["@sub-work", "@claude-work"], [codex(1, 1), claude(3)]).target, undefined)
  assert.equal(choose(["@sub-work", "@claude-work"], []).target, undefined)
  assert.equal(choose(["@sub-work", "@claude-work"], [codex(1, 1)]).target, undefined)
})

test("wiring: a role-based worker is rerouted through the active roles; a failing role read is silent", async () => {
  const h = harness({ reports: [codex(20, 80), claude()], idle: false })
  const out = await h.handlers.before_subagent_spawn({ patterns: ["@sub-work", "@claude-work"] }, h.ctx())
  assert.deepEqual(out.model, ["anthropic/claude-sonnet-5-5"])
  assert.match(out.note, /agent role/)
  assert.equal(await h.handlers.before_subagent_spawn({ patterns: ["@claude-work"] }, h.ctx()), undefined)
})

test("wiring: the subagent hook keeps Codex when usage is fine, unknown, or Claude is low; errors are silent", async () => {
  for (const reports of [[codex(80, 80), claude()], [], [codex(1, 1), claude(2)], [codex(1, 1)]]) {
    const h = harness({ reports })
    assert.equal(await h.handlers.before_subagent_spawn({ patterns: [ASTRA] }, h.ctx()), undefined)
  }
  const bad = harness({ throwOn: "reports" })
  assert.equal(await bad.handlers.before_subagent_spawn({ patterns: [ASTRA] }, bad.ctx()), undefined)
})

test("wiring: OMP_CODEX_USAGE_SWITCH=off disables the extension", async () => {
  const handlers = {}
  makeExtension({ guardPath: NO_GUARD, env: { OMP_CODEX_USAGE_SWITCH: "off" }, readReports: async () => [], readChains: async () => ({}) })({ on: (e, f) => (handlers[e] = f) })
  assert.deepEqual(Object.keys(handlers), [])
})

// ---- configurable thresholds ----

test("thresholds: no config gives today's defaults (20/25 and 10/15)", () => {
  const { thresholds, warning } = resolveThresholds(undefined)
  assert.equal(warning, undefined)
  assert.equal(thresholds.fiveHourMinLeft, 20)
  assert.equal(thresholds.sevenDayMinLeft, 10)
  assert.equal(thresholds.fiveHourMinLeft + thresholds.fiveHourMargin, 25)
  assert.equal(thresholds.sevenDayMinLeft + thresholds.sevenDayMargin, 15)
})

test("thresholds: custom values are honoured by assessCodex and step", () => {
  const { thresholds, warning } = resolveThresholds({ fiveHourTrigger: 30, fiveHourReturn: 40, sevenDayTrigger: 15, sevenDayReturn: 18 })
  assert.equal(warning, undefined)
  assert.equal(assessCodex([codex(25, 50)], NOW).state, "ok")
  assert.equal(assessCodex([codex(25, 50)], NOW, thresholds).state, "low")
  assert.equal(assessCodex([codex(50, 12)], NOW).state, "ok")
  assert.equal(assessCodex([codex(50, 12)], NOW, thresholds).state, "low")
  // moves back only above 40 (5h), not at 35
  const out = step(newState(), { model: ASTRA, reports: [codex(25, 80), claude()], chain: CHAINS[ASTRA], now: NOW, thresholds })
  assert.equal(out.action.type, "switch")
  assert.match(out.action.line, /40%/)
  assert.equal(assessCodex([codex(35, 80)], NOW, thresholds).recovered, false)
  assert.equal(assessCodex([codex(41, 80)], NOW, thresholds).recovered, true)
})

test("thresholds: invalid values fall back to defaults with one warning", () => {
  for (const raw of [
    { fiveHourTrigger: "20" },
    { fiveHourTrigger: -1 },
    { sevenDayTrigger: 101 },
    { fiveHourTrigger: 30, fiveHourReturn: 20 },
    { sevenDayTrigger: 12, sevenDayReturn: 11 },
    { fiveHourTrigger: Number.NaN },
  ]) {
    const { thresholds, warning } = resolveThresholds(raw)
    assert.equal(typeof warning, "string", JSON.stringify(raw))
    assert.equal(thresholds.fiveHourMinLeft, 20, JSON.stringify(raw))
    assert.equal(thresholds.sevenDayMinLeft, 10, JSON.stringify(raw))
    assert.equal(thresholds.fiveHourMargin, 5)
  }
  assert.equal(resolveThresholds("nope").thresholds.fiveHourMinLeft, 20)
  assert.equal(typeof resolveThresholds("nope").warning, "string")
})

test("thresholds: a trigger alone gets a return 5 above it", () => {
  const { thresholds } = resolveThresholds({ fiveHourTrigger: 30 })
  assert.equal(thresholds.fiveHourMinLeft, 30)
  assert.equal(thresholds.fiveHourMargin, 5)
})

test("wiring: configured thresholds reach the switch; an invalid config warns once and keeps defaults", async () => {
  const handlers = {}
  const notify = []
  const cur = { model: { provider: "openai-codex", id: "gpt-6.3-astra" } }
  const set = []
  makeExtension({ guardPath: NO_GUARD,
    now: () => NOW,
    readReports: async (_c, p) => [codex(25, 80), claude()].filter((r) => r.provider === p),
    readChains: async () => CHAINS,
    readThresholds: async () => ({ fiveHourTrigger: 30, fiveHourReturn: 40 }),
  })({
    on: (e, f) => (handlers[e] = f),
    setModel: async (m) => (set.push(`${m.provider}/${m.id}`), true),
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
  })
  const ctx = { model: cur.model, hasUI: true, ui: { notify: (m) => notify.push(m) }, isIdle: () => true, modelRegistry: { find: (p, i) => ({ provider: p, id: i }) } }
  await handlers.session_start({}, ctx)
  assert.deepEqual(set, ["anthropic/claude-opus-5-5"])

  const h2 = {}
  const n2 = []
  const set2 = []
  makeExtension({ guardPath: NO_GUARD,
    now: () => NOW,
    readReports: async (_c, p) => [codex(25, 80), claude()].filter((r) => r.provider === p),
    readChains: async () => CHAINS,
    readThresholds: async () => ({ fiveHourTrigger: "bad" }),
  })({ on: (e, f) => (h2[e] = f), setModel: async (m) => (set2.push(m.id), true), getThinkingLevel: () => "m", setThinkingLevel() {} })
  const c2 = { model: cur.model, hasUI: true, ui: { notify: (m) => n2.push(m) }, isIdle: () => true, modelRegistry: { find: (p, i) => ({ provider: p, id: i }) } }
  await h2.session_start({}, c2)
  await h2.input({}, c2)
  await h2.input({}, c2)
  assert.deepEqual(set2, [])
  assert.equal(n2.filter((m) => /threshold/i.test(m)).length, 1)
})
