// The native task-routing guard (claude-hook-bridge/task-routing.ts) lets an agent run without a
// `Model reason:` line only when every configured candidate is a small model. These tests pin which
// models count as small, and which seed-config agents therefore need a reason.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const { taskRoutingProblem } = await import(join(root, "extensions/claude-hook-bridge/task-routing.ts"))

// Direct model selectors (no role), so the candidates are exactly the model under test.
const needsReason = (model) => taskRoutingProblem({ agents: [{ name: "a", model }], modelRoles: {} }, "a", undefined, "do the lookup") !== undefined

const SMALL = [
  "anthropic/claude-haiku-5-5", "claude-haiku-5-5",
  "openai-codex/gpt-6-luna", "gpt-6-luna",
  "openai-codex/gpt-5.6-luna", "opencode-go/gpt-5.6-luna", "gpt-5.6-luna", "opencode-go/gpt-6-luna",
  "opencode-go/deepseek-v4.1-flash",
  "opencode-go/subq-savant-1.4-free", "opencode-go/some-future-model-free",
]
const NOT_SMALL = [
  "openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.1-terra", "openai-codex/gpt-6.3-astra",
  "anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5", "anthropic/claude-fable-5-2",
  "opencode-go/iceman-contributor-free", "opencode-go/beam-contributor", "opencode-go/Beam-Contributor-free",
  "openrouter/some-model-free", "other/subq-savant-1.4-free", "subq-savant-1.4-free",
  "opencode-go/deepseek-v4.1-flash-fast", "opencode-go/gpt-6.2-sol",
  "gpt-5.6-luna-pro", "evil/gpt-5.6-luna", "openai-codex/gpt-5.6-luna-pro", "opencode-go/evil/gpt-5.6-luna", "opencode-go/gpt-5.6-lunax",
  "totally-unknown-model",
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
