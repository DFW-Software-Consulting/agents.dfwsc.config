// The native task-routing guard (claude-hook-bridge/task-routing.ts) lets an agent run without a
// `Model reason:` line only when every configured candidate is a small model. These tests pin which
// models count as small, and which seed-config agents therefore need a reason.
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const { taskRoutingProblem, approvedFreeModels } = await import(join(root, "extensions/claude-hook-bridge/task-routing.ts"))

// Direct model selectors (no role), so the candidates are exactly the model under test.
const needsReason = (model) => taskRoutingProblem({ agents: [{ name: "a", model }], modelRoles: {} }, "a", undefined, "do the lookup") !== undefined

const SMALL = [
  "anthropic/claude-haiku-5-5", "claude-haiku-5-5",
  "openai-codex/gpt-6-luna", "gpt-6-luna",
  "openai-codex/gpt-5.6-luna", "opencode-go/gpt-5.6-luna", "gpt-5.6-luna", "opencode-go/gpt-6-luna",
  "opencode-go/deepseek-v4.1-flash",
  "opencode-go/subq-savant-1.4-free",
]
const NOT_SMALL = [
  "openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.1-terra", "openai-codex/gpt-6.3-astra",
  "anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5", "anthropic/claude-fable-5-2",
  "opencode-go/iceman-contributor-free", "opencode-go/beam-contributor", "opencode-go/Beam-Contributor-free",
  "openrouter/some-model-free", "other/subq-savant-1.4-free", "subq-savant-1.4-free",
  "opencode-go/deepseek-v4.1-flash-fast", "opencode-go/gpt-6.2-sol",
  "gpt-5.6-luna-pro", "evil/gpt-5.6-luna", "openai-codex/gpt-5.6-luna-pro", "opencode-go/evil/gpt-5.6-luna", "opencode-go/gpt-5.6-lunax",
  "opencode-go/some-future-model-free", "totally-unknown-model",
]

test("each small model passes without a reason, alone and with a :level suffix", () => {
  for (const m of SMALL) {
    assert.equal(needsReason(m), false, m)
    assert.equal(needsReason(`${m}:high`), false, `${m}:high`)
  }
})

test("larger, contributor, other-provider, lookalike and unknown models still need a reason", () => {
  for (const m of NOT_SMALL) {
    assert.equal(needsReason(m), true, m)
    assert.equal(needsReason(`${m}:high`), true, `${m}:high`)
  }
})

test("indented freeModelWatch headers do not opt into training models", async () => {
  const { approvedFreeModels } = await import(join(root, "extensions/claude-hook-bridge/task-routing.ts"))
  const config = "modelRoles:\n  sub-small: opencode-go/beam-contributor\n  freeModelWatch:\n    allowTrains: true\n"
  const approved = approvedFreeModels(config, {
    models: { "beam-contributor": { terms: "trains", tools: true, deprecated: false } },
  })
  assert.deepEqual([...approved], [])
})

test("a watcher-approved opted-in free candidate passes, but the same selector without approval does not", async () => {
  const { approvedFreeModels } = await import(join(root, "extensions/claude-hook-bridge/task-routing.ts"))
  const config = "modelRoles:\n  sub-small: opencode-go/beam-contributor\nfallbackChains:\n  opencode-go/beam-contributor: [ opencode-go/iceman-contributor-free ]\nfreeModelWatch:\n  allowTrains: true\n"
  const approved = approvedFreeModels(config, { models: {
    "beam-contributor": { terms: "trains", tools: true, deprecated: false },
    "iceman-contributor-free": { terms: "trains", tools: true, deprecated: false },
  } })
  const routing = { agents: [{ name: "a", model: ["opencode-go/beam-contributor", "opencode-go/iceman-contributor-free"] }], modelRoles: {}, approvedFreeModels: approved }
  assert.equal(taskRoutingProblem(routing, "a", undefined, "lookup"), undefined)
  assert.notEqual(taskRoutingProblem({ ...routing, approvedFreeModels: new Set() }, "a", undefined, "lookup"), undefined)

  const declared = 'task:\n  agentModelOverrides:\n    scout: "@sub-small, opencode-go/iceman-contributor-free, @claude-small"\nfreeModelWatch:\n  allowTrains: true\n'
  const declaredApproved = approvedFreeModels(declared, { models: {
    "iceman-contributor-free": { terms: "trains", tools: true, deprecated: false },
  } })
  assert.ok(declaredApproved.has("opencode-go/iceman-contributor-free"))
  assert.equal(taskRoutingProblem({
    agents: [{ name: "scout", model: ["@sub-small"] }],
    modelRoles: { "sub-small": "opencode-go/iceman-contributor-free", "claude-small": "anthropic/claude-haiku-5-5" },
    agentModelOverrides: { scout: "@sub-small, opencode-go/iceman-contributor-free, @claude-small" },
    approvedFreeModels: declaredApproved,
  }, "scout", undefined, "lookup"), undefined)
})

test("active CLI train and unknown selections are small only for the current sub-small", () => {
  const routing = (model, state) => ({
    agents: [{ name: "a", model: [`opencode-go/${model}`] }],
    modelRoles: {},
    approvedFreeModels: approvedFreeModels(`modelRoles:\n  sub-small: opencode-go/${model}\nfreeModelWatch:\n  allowTrains: false\n`, state),
  })
  const trainState = {
    models: { "beam-contributor": { terms: "trains", tools: true, deprecated: false } },
    explicitSelections: { "beam-contributor": { terms: "trains" } },
  }
  assert.equal(taskRoutingProblem(routing("beam-contributor", trainState), "a", undefined, "lookup"), undefined)

  const unknownState = {
    models: { "mystery-free": { terms: "unknown", tools: true, deprecated: false } },
    explicitSelections: { "mystery-free": { terms: "unknown" } },
  }
  assert.equal(taskRoutingProblem(routing("mystery-free", unknownState), "a", undefined, "lookup"), undefined)

  const oldEvidence = {
    models: { "iceman-contributor-free": { terms: "trains", tools: true, deprecated: false } },
    explicitSelections: { "beam-contributor": { terms: "trains" } },
  }
  assert.notEqual(taskRoutingProblem(routing("iceman-contributor-free", oldEvidence), "a", undefined, "lookup"), undefined)

  const termsChanged = {
    models: { "beam-contributor": { terms: "unknown", tools: true, deprecated: false } },
    explicitSelections: { "beam-contributor": { terms: "trains" } },
  }
  assert.notEqual(taskRoutingProblem(routing("beam-contributor", termsChanged), "a", undefined, "lookup"), undefined)
})

test("incomplete, tool-less, and deprecated watcher metadata is rejected", async () => {
  const { approvedFreeModels } = await import(join(root, "extensions/claude-hook-bridge/task-routing.ts"))
  const config = "opencode-go/beam-contributor\nfreeModelWatch:\n  allowTrains: true\n"
  const models = {
    "beam-contributor": { terms: "trains", tools: true, deprecated: false },
    "missing-tools": { terms: "trains", deprecated: false },
    "no-tools": { terms: "trains", tools: false, deprecated: false },
    "deprecated": { terms: "trains", tools: true, deprecated: true },
  }
  const approved = approvedFreeModels(config + "opencode-go/missing-tools opencode-go/no-tools opencode-go/deprecated", { models })
  assert.deepEqual([...approved], ["opencode-go/beam-contributor"])
})

test("approved free candidates work with a thinking suffix while unapproved :high stays guarded", async () => {
  const { approvedFreeModels } = await import(join(root, "extensions/claude-hook-bridge/task-routing.ts"))
  const config = "opencode-go/beam-contributor\nfreeModelWatch:\n  allowTrains: true\n"
  const approved = approvedFreeModels(config, { models: {
    "beam-contributor": { terms: "trains", tools: true, deprecated: false },
  } })
  assert.equal(taskRoutingProblem({
    agents: [{ name: "a", model: ["opencode-go/beam-contributor:high"] }],
    modelRoles: {},
    approvedFreeModels: approved,
  }, "a", undefined, "lookup"), undefined)
  assert.notEqual(taskRoutingProblem({
    agents: [{ name: "a", model: ["opencode-go/iceman-contributor-free:high"] }],
    modelRoles: {},
    approvedFreeModels: approved,
  }, "a", undefined, "lookup"), undefined)
})

test("cached approval does not read config or state on a cache hit", async () => {
  const { cachedApprovedFreeModels } = await import(join(root, "extensions/claude-hook-bridge/task-routing.ts"))
  const config = "opencode-go/beam-contributor\nfreeModelWatch:\n  allowTrains: true\n"
  const state = { models: { "beam-contributor": { terms: "trains", tools: true, deprecated: false } } }
  let configReads = 0
  let stateReads = 0
  const cache = {}
  const read = () => cachedApprovedFreeModels(
    cache,
    "config-signature",
    "state-signature",
    () => { configReads++; return config },
    () => { stateReads++; return state },
  )
  assert.ok(read().has("opencode-go/beam-contributor"))
  assert.ok(read().has("opencode-go/beam-contributor"))
  assert.equal(configReads, 1)
  assert.equal(stateReads, 1)
})

test("cached approval notices atomic grant and revocation of state and opt-in", async () => {
  const { cachedApprovedFreeModels } = await import(join(root, "extensions/claude-hook-bridge/task-routing.ts"))
  const dir = mkdtempSync(join(tmpdir(), "task-routing-cache-"))
  try {
    const configPath = join(dir, "config.yml")
    const statePath = join(dir, "state.json")
    const signature = (path) => {
      const stat = statSync(path, { bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    }
    const config = "task:\n  agentModelOverrides:\n    scout: \"opencode-go/beam-contributor\"\nfreeModelWatch:\n  allowTrains: true\n"
    const state = JSON.stringify({ models: { "beam-contributor": { terms: "trains", tools: true, deprecated: false } } })
    writeFileSync(configPath, config)
    writeFileSync(statePath, state)
    const cache = {}
    const read = () => cachedApprovedFreeModels(
      cache,
      signature(configPath),
      signature(statePath),
      () => readFileSync(configPath, "utf8"),
      () => JSON.parse(readFileSync(statePath, "utf8")),
    )
    assert.ok(read().has("opencode-go/beam-contributor"))
    writeFileSync(join(dir, "state.next"), JSON.stringify({ models: {} }))
    rmSync(statePath)
    writeFileSync(statePath, readFileSync(join(dir, "state.next")))
    assert.equal(read().has("opencode-go/beam-contributor"), false)
    writeFileSync(join(dir, "config.next"), config.replace("allowTrains: true", "allowTrains: false"))
    rmSync(configPath)
    writeFileSync(configPath, readFileSync(join(dir, "config.next")))
    assert.equal(read().has("opencode-go/beam-contributor"), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- the real seed config and agents folder ---
function parse(text) {
  const rootObj = {}
  const stack = [[-1, rootObj]]
  for (const raw of text.split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue
    const indent = raw.length - raw.trimStart().length
    const m = /^([^:]+):\s*(.*)$/.exec(raw.trim())
    if (!m) continue
    while (stack.at(-1)[0] >= indent) stack.pop()
    const parent = stack.at(-1)[1]
    const [, key, value] = m
    if (value === "") { parent[key] = {}; stack.push([indent, parent[key]]) }
    else parent[key] = value.replace(/^"|"$/g, "")
  }
  return rootObj
}
const cfg = parse(readFileSync(join(root, "config.yml"), "utf8"))
const overrides = cfg.task?.agentModelOverrides ?? {}
const setups = { "default setup": cfg.modelRoles, ...Object.fromEntries(Object.entries(cfg.modelPresets).map(([n, p]) => [n, p.modelRoles])) }
const agentsDir = join(root, "agents")
const own = readdirSync(agentsDir).filter((f) => f.endsWith(".md")).map((f) => {
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(join(agentsDir, f), "utf8"))[1]
  return { name: /^name:\s*(.*)$/m.exec(fm)[1].trim(), model: /^model:\s*"?(.*?)"?\s*$/m.exec(fm)[1] }
})
// omp 19.7.0 bundled agents (omp agents unpack) and their own model lines.
const builtin = [{ name: "scout", model: "@smol" }, { name: "sonic", model: "@smol" }, { name: "task", model: "@task" }, { name: "reviewer", model: "@slow" }, { name: "security-reviewer" }]
const agents = [...own, ...builtin]
const needing = (roles) => agents.filter((a) => taskRoutingProblem({ agents, modelRoles: roles, agentModelOverrides: overrides }, a.name, undefined, "lookup") !== undefined).map((a) => a.name)

const SMALL_AGENTS = ["Explore", "check", "codebase-locator", "scout", "sonic"]

test("lookup agents and the bundled scout and sonic need no reason in the default setup and every preset", () => {
  for (const [setup, roles] of Object.entries(setups)) {
    const need = needing(roles)
    for (const name of SMALL_AGENTS) assert.ok(!need.includes(name), `${setup}: ${name} needs a reason`)
  }
})

test("work-tier agents (sub-work and a Claude work model) keep needing a reason where a candidate is not small", () => {
  // @sub-work, @claude-work: gpt-5.6-luna is small, Sonnet is not, so a reason is required.
  const need = needing(setups["default setup"])
  for (const name of ["executor", "general-purpose", "reviewer", "security-reviewer", "antipattern-sniffer"]) assert.ok(need.includes(name), `${name} should need a reason in the default setup`)
  // The bundled task agent runs on the small task role.
  assert.ok(!need.includes("task"), "task should need no reason in the default setup")
})
