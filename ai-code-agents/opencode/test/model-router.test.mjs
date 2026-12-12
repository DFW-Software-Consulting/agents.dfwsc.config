// Unit tests for the model-router plugin: family order, quota classification, shared state.
// No model, network or provider call is made; errors and routes are plain data.

import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ocRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const router = await import(join(ocRoot, "plugins/model-router/index.ts"))
const { chooseModel, classifyLimit, resetTime, loadState, saveState } = router
const routes = JSON.parse(readFileSync(join(ocRoot, "plugins/model-router/routes.json"), "utf8"))

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0)
const MIN = 60 * 1000
const pick = (agent, over = {}) => chooseModel({ agent, explicitModel: undefined, routes, exhausted: {}, now: NOW, ...over })

test("ChatGPT family is chosen first for routed agents", () => {
  assert.match(pick("executor"), /^openai\//)
  assert.match(pick("explore"), /^openai\//)
  assert.match(pick("cloud-architect"), /^openai\//)
})

test("OpenCode Go is chosen when ChatGPT is in cooldown", () => {
  assert.match(pick("executor", { exhausted: { openai: NOW + 30 * MIN } }), /^opencode-go\//)
})

test("Claude is chosen when ChatGPT and Go are both in cooldown, and when every family is", () => {
  assert.match(pick("executor", { exhausted: { openai: NOW + MIN, "opencode-go": NOW + MIN } }), /^claude-agent\//)
  assert.match(pick("executor", { exhausted: { openai: NOW + MIN, "opencode-go": NOW + MIN, "claude-agent": NOW + MIN } }), /^claude-agent\//)
})

test("cooldown expiry returns the family to the rotation", () => {
  assert.match(pick("executor", { exhausted: { openai: NOW - 1 } }), /^openai\//)
  assert.match(pick("executor", { exhausted: { openai: NOW } }), /^openai\//)
})

test("pinned agents are never touched", () => {
  for (const agent of ["dfwsc-reviewer", "antipattern-sniffer", "spec-reviewer"]) assert.equal(pick(agent), undefined, agent)
})

test("an explicit model is respected and unknown agents are left alone", () => {
  assert.equal(pick("executor", { explicitModel: "opencode-go/glm-5.3-flash" }), undefined)
  assert.equal(pick("no-such-agent"), undefined)
  assert.equal(pick(undefined), undefined)
})

test("tiers map to distinct models and per-agent overrides apply", () => {
  assert.equal(pick("explore", { exhausted: { openai: NOW + MIN } }), routes.tiers.fast["opencode-go"])
  assert.equal(pick("explore", { exhausted: { openai: NOW + MIN, "opencode-go": NOW + MIN } }), "claude-agent/haiku")
  assert.equal(pick("executor", { exhausted: { openai: NOW + MIN, "opencode-go": NOW + MIN } }), "claude-agent/sonnet")
  assert.equal(pick("cloud-architect", { exhausted: { openai: NOW + MIN, "opencode-go": NOW + MIN } }), "claude-agent/opus")
  assert.equal(pick("performance-engineer", { exhausted: { openai: NOW + MIN } }), "opencode-go/minimax-m3")
})

test("the live-probe Go limit error is classified as opencode-go", () => {
  const error = {
    type: "provider.go-limit",
    status: 429,
    message: "OpenCode Go 5 hour usage limit reached. Switch to a free model, or turn on Extra Usage...",
  }
  assert.equal(classifyLimit(error), "opencode-go")
})

test("ChatGPT and Claude quota errors are classified by type or message", () => {
  assert.equal(classifyLimit({ type: "provider.chatgpt-limit", message: "ChatGPT usage limit reached" }), "openai")
  assert.equal(classifyLimit({ type: "provider.chatgpt-workspace-limit", message: "x" }), "openai")
  assert.equal(classifyLimit({ type: "provider.unknown", status: 429, message: "subscription_sharing_usage_limit_exceeded" }), "openai")
  assert.equal(
    classifyLimit({ type: "provider.rate-limit", status: 429, message: "Claude Code subscription limit reached (five hour). Resets at 12/12/2026, 5:00 PM UTC." }),
    "claude-agent",
  )
})

test("a transient 429 or 5xx is not a quota error", () => {
  assert.equal(classifyLimit({ type: "provider.rate-limit", status: 429, message: "Too many requests, slow down" }), null)
  assert.equal(classifyLimit({ type: "provider.transport", status: 503, message: "Service unavailable" }), null)
  assert.equal(classifyLimit({ type: "provider.timeout", message: "timed out" }), null)
  assert.equal(classifyLimit({ type: "provider.free-limit", status: 429, message: "Free usage limit" }), null)
  assert.equal(classifyLimit(undefined), null)
  assert.equal(classifyLimit({}), null)
})

test("resetTime uses retryAfterMs, then a parsable Resets at, else the cooldown", () => {
  assert.equal(resetTime({ retryAfterMs: 90 * MIN }, NOW, 60), NOW + 90 * MIN)
  assert.equal(resetTime({ message: "limit. Resets at 2026-12-12T18:00:00Z." }, NOW, 60), Date.UTC(2026, 11, 12, 18, 0, 0))
  assert.equal(resetTime({ message: "OpenCode Go 5 hour usage limit reached." }, NOW, 45), NOW + 45 * MIN)
  assert.equal(resetTime({ message: "Resets at tomorrow-ish" }, NOW, 60), NOW + 60 * MIN)
  assert.equal(resetTime({ message: "Resets at 2020-01-01T00:00:00Z." }, NOW, 60), NOW + 60 * MIN)
  assert.equal(resetTime({ retryAfterMs: 0 }, NOW, 60), NOW + 60 * MIN)
})

test("state round-trips, drops expired entries and tolerates missing or corrupt files", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-state-"))
  const path = join(dir, "nested", "model-router-state.json")
  assert.deepEqual(loadState(path, NOW).exhausted, {})
  assert.equal(saveState(path, { exhausted: { openai: NOW + MIN, "opencode-go": NOW - MIN } }), true)
  assert.deepEqual(loadState(path, NOW).exhausted, { openai: NOW + MIN })
  assert.deepEqual(readdirSync(join(dir, "nested")), ["model-router-state.json"], "no temp file is left behind")
  writeFileSync(path, "{ not json")
  assert.deepEqual(loadState(path, NOW).exhausted, {})
  writeFileSync(path, JSON.stringify({ exhausted: { openai: "soon", "claude-agent": NOW + MIN, bogus: NOW + MIN } }))
  assert.deepEqual(loadState(path, NOW).exhausted, { "claude-agent": NOW + MIN })
  writeFileSync(path, JSON.stringify([1, 2]))
  assert.deepEqual(loadState(path, NOW).exhausted, {})
})

test("saveState never throws when the location is unwritable", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-state-"))
  writeFileSync(join(dir, "afile"), "x")
  assert.equal(saveState(join(dir, "afile", "state.json"), { exhausted: {} }), false)
  assert.equal(existsSync(join(dir, "afile", "state.json")), false)
})

test("routes.json is shaped as the router expects", () => {
  assert.deepEqual(routes.order, ["openai", "opencode-go", "claude-agent"])
  assert.deepEqual([...routes.pinned].sort(), ["antipattern-sniffer", "dfwsc-reviewer", "spec-reviewer"])
  assert.equal(routes.cooldownMinutes, 60)
  for (const tier of ["fast", "standard", "deep"]) for (const family of routes.order) assert.match(routes.tiers[tier][family], new RegExp(`^${family}/`))
  for (const [agent, entry] of Object.entries(routes.agents)) {
    assert.ok(routes.tiers[entry.tier], `${agent} has a known tier`)
    assert.ok(!routes.pinned.includes(agent), `${agent} is not both routed and pinned`)
  }
})

test("every model id in routes.json is in the captured catalog fixture", () => {
  const catalog = new Set(readFileSync(join(ocRoot, "test/fixtures/opencode-models.txt"), "utf8").split("\n").map((l) => l.trim()).filter(Boolean))
  const ids = [
    ...Object.values(routes.tiers).flatMap((t) => Object.values(t)),
    ...Object.values(routes.agents).flatMap((a) => Object.values(a.models ?? {})),
  ]
  for (const id of ids) assert.ok(catalog.has(id), `${id} is missing from the catalog`)
})

// ---- review fixes ------------------------------------------------------------

test("loadState drops an entry whose expiry is more than 8 days ahead", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-cap-"))
  const path = join(dir, "state.json")
  const DAY = 24 * 60 * MIN
  writeFileSync(path, JSON.stringify({ version: 1, exhausted: { openai: NOW + 9 * DAY, "opencode-go": NOW + 7 * DAY, "claude-agent": NOW + 8 * DAY + MIN } }))
  assert.deepEqual(loadState(path, NOW).exhausted, { "opencode-go": NOW + 7 * DAY })
})

function fakeCtx() {
  const hooks = {}
  return {
    hooks,
    ctx: {
      tool: { hook: async (name, fn) => void (hooks[`tool:${name}`] = fn) },
      session: { hook: async (name, fn) => void (hooks[`session:${name}`] = fn) },
    },
  }
}
const tmpDeps = () => {
  const dir = mkdtempSync(join(tmpdir(), "router-wire-"))
  return { dir, deps: { env: {}, offFile: join(dir, "model-router.off"), statePath: join(dir, "state", "model-router-state.json") } }
}

test("wiring: with the kill switch file present input.model is left untouched, without it the model is set", async () => {
  const { dir, deps } = tmpDeps()
  const { ctx, hooks } = fakeCtx()
  await router.makeSetup(deps)(ctx)
  const routed = { agent: "executor", prompt: "x" }
  await hooks["tool:execute.before"]({ tool: "subagent", input: routed })
  assert.match(routed.model, /^openai\//)
  writeFileSync(join(dir, "model-router.off"), "")
  const off = { agent: "executor", prompt: "x" }
  await hooks["tool:execute.before"]({ tool: "subagent", input: off })
  assert.equal("model" in off, false)
  const viaEnv = { agent: "executor" }
  const envCase = tmpDeps()
  const env = fakeCtx()
  await router.makeSetup({ ...envCase.deps, env: { OPENCODE_MODEL_ROUTER: "off" } })(env.ctx)
  await env.hooks["tool:execute.before"]({ tool: "subagent", input: viaEnv })
  assert.equal("model" in viaEnv, false)
})

test("wiring: the retry hook with the observed provider.go-limit error writes the exhausted entry and sets no-retry", async () => {
  const { deps } = tmpDeps()
  const { ctx, hooks } = fakeCtx()
  await router.makeSetup(deps)(ctx)
  const before = Date.now()
  const event = { error: { type: "provider.go-limit", status: 429, message: "usage limit" } }
  await hooks["session:retry"](event)
  assert.deepEqual(event.decision, { retry: false })
  const saved = JSON.parse(readFileSync(deps.statePath, "utf8"))
  assert.ok(saved.exhausted["opencode-go"] > before)
  const next = { agent: "executor" }
  await hooks["tool:execute.before"]({ tool: "subagent", input: next })
  assert.match(next.model, /^openai\//) // only Go is exhausted; ChatGPT still first
  const plain = { error: { status: 429, message: "slow down" } }
  await hooks["session:retry"](plain)
  assert.equal(plain.decision, undefined)
})

const limitEvent = () => ({ error: { type: "provider.go-limit", status: 429, message: "usage limit" } })

test("wiring: with the env switch off the retry hook records nothing and leaves the decision alone", async () => {
  const { deps } = tmpDeps()
  const { ctx, hooks } = fakeCtx()
  await router.makeSetup({ ...deps, env: { OPENCODE_MODEL_ROUTER: "off" } })(ctx)
  const event = limitEvent()
  await hooks["session:retry"](event)
  assert.equal(event.decision, undefined)
  assert.equal(existsSync(deps.statePath), false)
})

test("wiring: with a fresh off file the retry hook records nothing and leaves the decision alone", async () => {
  const { dir, deps } = tmpDeps()
  const { ctx, hooks } = fakeCtx()
  await router.makeSetup(deps)(ctx)
  writeFileSync(join(dir, "model-router.off"), "")
  const event = limitEvent()
  await hooks["session:retry"](event)
  assert.equal(event.decision, undefined)
  assert.equal(existsSync(deps.statePath), false)
})

test("wiring: with the switch not active the retry hook records the family and stops the retry", async () => {
  const { deps } = tmpDeps()
  const { ctx, hooks } = fakeCtx()
  await router.makeSetup(deps)(ctx)
  const event = limitEvent()
  await hooks["session:retry"](event)
  assert.deepEqual(event.decision, { retry: false })
  assert.ok(JSON.parse(readFileSync(deps.statePath, "utf8")).exhausted["opencode-go"] > 0)
})
