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
const PROVIDERS = ["anthropic", "openai-codex"]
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

test("presets and top-level roles use only anthropic and openai-codex", () => {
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
    assert.ok(chain.every((c) => provider(c) === other(provider(m))), `${m} chain ${chain}`)
  }
})

test("chain keys carry no thinking level, so omp's base match covers every role level", () => {
  // The small parser above splits a key at its first colon, so read the key lines raw.
  const keys = [...readFileSync(file, "utf8").matchAll(/^ {4}([a-z-]+\/[^\s]+): \[/gm)].map((m) => m[1])
  assert.ok(keys.length > 0)
  for (const k of keys) assert.equal(k, base(k), `chain key ${k} has a thinking suffix; omp would match only that level`)
})
