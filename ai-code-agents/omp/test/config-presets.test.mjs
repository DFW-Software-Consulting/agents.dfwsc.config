// Seed config.yml: every model preset keeps the five subagent tier roles, uses only providers this
// setup logs in to, and every Claude or ChatGPT model it names has a fallback to the other provider.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const file = join(dirname(fileURLToPath(import.meta.url)), "..", "config.yml")

// Small reader for the shapes this file uses: nested "key: value" maps and one-line [a, b] lists.
function parse(text) {
  const root = {}
  const stack = [[-1, root]]
  for (const raw of text.split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue
    const indent = raw.length - raw.trimStart().length
    const m = /^([^:]+):\s*(.*)$/.exec(raw.trim())
    if (!m) continue
    while (stack.at(-1)[0] >= indent) stack.pop()
    const parent = stack.at(-1)[1]
    const [, key, value] = m
    if (value === "") {
      parent[key] = {}
      stack.push([indent, parent[key]])
    } else if (value.startsWith("[")) {
      parent[key] = value.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean)
    } else parent[key] = value
  }
  return root
}

const cfg = parse(readFileSync(file, "utf8"))
const presets = cfg.modelPresets ?? {}
const chains = cfg.retry?.fallbackChains ?? {}
const TIERS = ["sub-small", "sub-work", "claude-small", "claude-work", "claude-deep"]
// opencode-go is allowed for the small workers only (JC, 2026-12-20: its free model); its API key is the OpenCode Go plan.
const PROVIDERS = ["anthropic", "openai-codex", "opencode-go"]
const other = (p) => (p === "anthropic" ? "openai-codex" : "anthropic")
// omp's chain lookup (gR/R in the omp binary's bundled coding-agent source) matches a chain key
// without a thinking level against a model selected with one (match kind "base"), so a role
// `anthropic/claude-opus-5-5:high` uses the chain keyed `anthropic/claude-opus-5-5`. base() mirrors that.
const base = (sel) => sel.replace(/:(minimal|low|medium|high|xhigh|max|auto)$/, "")
const provider = (sel) => sel.split("/")[0]

test("the seed defines the five presets", () => {
  assert.deepEqual(Object.keys(presets).sort(), [
    "claude-fable-codex-workers", "claude-fable-max", "claude-opus", "codex-astra-claude-workers", "codex-sol",
  ])
})

test("every preset defines the five tier roles, and the claude-* roles stay on Claude", () => {
  for (const [name, p] of Object.entries(presets)) {
    for (const t of TIERS) assert.ok(p.modelRoles[t], `${name} has no ${t}`)
    for (const t of ["claude-small", "claude-work", "claude-deep"])
      assert.equal(provider(p.modelRoles[t]), "anthropic", `${name} ${t}`)
  }
})

test("presets and top-level roles use only anthropic, openai-codex and opencode-go", () => {
  for (const [name, p] of Object.entries(presets)) {
    assert.equal(p.advisorEnabled, undefined, `${name} keeps the ignored advisorEnabled`)
    for (const [role, sel] of Object.entries(p.modelRoles))
      assert.ok(PROVIDERS.includes(provider(sel)), `${name} ${role}: ${sel}`)
  }
  for (const [role, sel] of Object.entries(cfg.modelRoles ?? {}))
    assert.ok(PROVIDERS.includes(provider(sel)), `modelRoles ${role}: ${sel}`)
})

test("the seed defines the top-level roles, including the tiers", () => {
  for (const t of TIERS) assert.ok(cfg.modelRoles?.[t], `modelRoles has no ${t}`)
})

test("every model named in a role or preset has a chain to the other provider", () => {
  const used = new Set([...Object.values(cfg.modelRoles ?? {}), ...Object.values(presets).flatMap((p) => Object.values(p.modelRoles))].map(base))
  assert.ok(used.size > 0)
  for (const m of used) {
    const chain = chains[m]
    assert.ok(chain?.length, `no fallbackChains entry for ${m}`)
    if (provider(m) === "opencode-go") assert.ok(chain.some((c) => provider(c) !== "opencode-go"), `${m} chain ${chain} never leaves opencode-go`)
    else assert.ok(chain.every((c) => provider(c) === other(provider(m)) || provider(c) === "opencode-go"), `${m} chain ${chain}`)
  }
})

test("chain keys carry no thinking level, so omp's base match covers every role level", () => {
  // The small parser above splits a key at its first colon, so read the key lines raw.
  const keys = [...readFileSync(file, "utf8").matchAll(/^ {4}([a-z-]+\/[^\s]+): \[/gm)].map((m) => m[1])
  assert.ok(keys.length > 0)
  for (const k of keys) assert.equal(k, base(k), `chain key ${k} has a thinking suffix; omp would match only that level`)
})

// Tier rule (JC, 2026-12-20): every model a spawned subagent can get is at least one tier below
// that setup's `default`, fallback chains included. Order comes from the fallback chains in config.yml.
const TIER_OF = {
  "openai-codex/gpt-5.6-luna": 0, "openai-codex/gpt-6-luna": 0, "anthropic/claude-haiku-5-5": 0,
  "opencode-go/gpt-5.6-luna": 0, "opencode-go/deepseek-v4.1-flash": 0,
  // small by role, size unverified; free for a limited time, daily request limit, not used for training
  "opencode-go/subq-savant-1.4-free": 0,
  "openai-codex/gpt-6.2-sol": 1, "openai-codex/gpt-6.1-terra": 1, "anthropic/claude-sonnet-5-5": 1,
  "openai-codex/gpt-6.3-astra": 2, "anthropic/claude-opus-5-5": 2,
  "anthropic/claude-fable-5-2": 3,
}
// Roles agent files or omp's built-in agents (task, sonic) can run on. plan, slow and advisor are not
// listed: no agent file uses them and the Plan agent is pinned to claude-deep.
const WORKER_ROLES = ["sub-small", "sub-work", "claude-small", "claude-work", "claude-deep", "task", "smol"]
const tierOf = (sel) => {
  const t = TIER_OF[base(sel)]
  assert.notEqual(t, undefined, `model ${sel} has no tier in this test; classify it`)
  return t
}
// The model plus every model a chain walk can reach from it.
function reachable(sel) {
  const seen = new Set()
  const walk = (s) => {
    if (seen.has(base(s))) return
    seen.add(base(s))
    for (const next of chains[base(s)] ?? []) walk(next)
  }
  walk(sel)
  return [...seen]
}
const setups = { "default setup": cfg.modelRoles ?? {}, ...Object.fromEntries(Object.entries(presets).map(([n, p]) => [n, p.modelRoles])) }

test("every subagent role is at least one tier below default, fallbacks included", () => {
  for (const [name, roles] of Object.entries(setups)) {
    const parent = tierOf(roles.default)
    for (const role of WORKER_ROLES) {
      if (!roles[role]) continue
      for (const m of reachable(roles[role]))
        assert.ok(tierOf(m) < parent, `${name}: ${role} (${roles[role]}) can reach ${m}, not below default ${roles.default}`)
    }
  }
})

test("no contributor model (prompts used for training) appears in a role or chain", () => {
  assert.doesNotMatch(readFileSync(file, "utf8"), /contributor/)
})

// omp's bundled scout (lookups) and sonic (mechanical edits and data collection) agents default to
// omp's own smol/task roles. Route them to the small tier like Explore, check and codebase-locator;
// presets replace only modelRoles, so the role names make this hold in every preset.
test("the bundled scout and sonic agents run on the small-tier roles", () => {
  const o = cfg.task?.agentModelOverrides ?? {}
  for (const name of ["scout", "sonic"]) {
    assert.equal(String(o[name]).replace(/^"|"$/g, ""), "@sub-small, @claude-small", `task.agentModelOverrides.${name}`)
  }
  for (const [setup, roles] of Object.entries(setups))
    for (const r of ["sub-small", "claude-small"]) assert.ok(roles[r], `${setup} defines ${r}`)
})

// Lookups (small workers) fall back to Haiku before any ChatGPT/Codex model, so they spend no Codex quota (JC, 2026-12-20).
test("lookup chains have the exact order: subq, deepseek, haiku, gpt-5.6-luna", () => {
  assert.deepEqual(chains["opencode-go/subq-savant-1.4-free"], ["opencode-go/deepseek-v4.1-flash", "anthropic/claude-haiku-5-5", "openai-codex/gpt-5.6-luna"])
  assert.deepEqual(chains["opencode-go/deepseek-v4.1-flash"], ["anthropic/claude-haiku-5-5", "openai-codex/gpt-5.6-luna"])
})

// Every agent omp ships (omp agents unpack, 19.7.0) with the model it gets when no override is set.
// security-reviewer has no model line, so omp gives it the parent's model: it needs an override.
const BUILTIN_DEFAULT_ROLES = { scout: ["smol"], sonic: ["smol"], task: ["task"], reviewer: ["slow"], "security-reviewer": [] }
const unq = (v) => String(v).replace(/^"|"$/g, "")

test("the default setup defines the task role, below default", () => {
  const roles = setups["default setup"]
  assert.ok(roles.task, "modelRoles has no task role: omp's bundled task agent would run on the parent's model")
  assert.ok(tierOf(roles.task) < tierOf(roles.default))
})

test("every bundled agent resolves below default in the default setup and every preset, fallbacks included", () => {
  const overrides = cfg.task?.agentModelOverrides ?? {}
  for (const [name, roles] of Object.entries(setups)) {
    const parent = tierOf(roles.default)
    for (const [agent, defaults] of Object.entries(BUILTIN_DEFAULT_ROLES)) {
      const wanted = overrides[agent] ? unq(overrides[agent]).split(",").map((r) => r.trim().replace(/^@/, "")) : defaults
      assert.ok(wanted.length > 0, `${agent} has no model line and no override: it runs on the parent's model`)
      for (const role of wanted) {
        assert.ok(roles[role], `${name}: ${agent} uses role ${role}, which this setup leaves unset (it would run on the parent's model)`)
        for (const m of reachable(roles[role]))
          assert.ok(tierOf(m) < parent, `${name}: ${agent} via ${role} (${roles[role]}) can reach ${m}, not below default ${roles.default}`)
      }
    }
  }
})
