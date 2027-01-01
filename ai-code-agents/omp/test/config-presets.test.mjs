// Seed config.yml: every model preset keeps the seven subagent tier roles, uses only providers this
// setup logs in to, and every Claude or ChatGPT model it names has a fallback to the other provider.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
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
const TIERS = ["sub-small", "sub-work", "sub-deep", "claude-small", "claude-work", "claude-deep", "claude-opus"]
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

test("every preset defines the seven tier roles, and the claude-* roles stay on Claude", () => {
  for (const [name, p] of Object.entries(presets)) {
    for (const t of [...TIERS, "claude-review"]) assert.ok(p.modelRoles[t], `${name} has no ${t}`)
    for (const t of ["claude-small", "claude-work", "claude-deep", "claude-opus", "claude-review"])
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
  for (const t of [...TIERS, "claude-review"]) assert.ok(cfg.modelRoles?.[t], `modelRoles has no ${t}`)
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
  "openai-codex/gpt-6.2-sol": 1, "openai-codex/gpt-6.1-sol": 1, "openai-codex/gpt-6.1-terra": 1, "anthropic/claude-sonnet-5-5": 1,
  "openai-codex/gpt-6.3-astra": 2, "anthropic/claude-opus-5-5": 2,
  "anthropic/claude-fable-5-2": 3,
}
// Roles agent files or omp's built-in agents (task, sonic) can run on. plan, slow and advisor are not
// listed: no agent file uses them and Plan and orchestrator use sub-deep and claude-opus.
const WORKER_ROLES = ["sub-small", "sub-work", "sub-deep", "claude-small", "claude-work", "claude-deep", "claude-opus", "claude-review", "task", "smol"]
// claude-opus and its non-Claude twin sub-deep are the only roles that may sit at the parent's own tier (JC, 2026-12-20); every other role stays strictly below.
const EQUAL_OK = ["claude-opus", "sub-deep"]
// Each non-Claude tier model falls back first to its Claude tier (JC, 2026-12-20): small -> Haiku, work -> Sonnet,
// deep -> Opus. Chains are keyed by model, so this is an allowlist of three model edges, not a per-role rule. The
// walk follows these edges like any other (see reachable); the allowlist only identifies the counterpart for the
// exact exception list below.
const CLAUDE_TIER_FALLBACK = {
  "opencode-go/subq-savant-1.4-free": "anthropic/claude-haiku-5-5",
  "openai-codex/gpt-5.6-luna": "anthropic/claude-sonnet-5-5",
  "openai-codex/gpt-6.1-sol": "anthropic/claude-opus-5-5",
}
const tierOf = (sel) => {
  const t = TIER_OF[base(sel)]
  assert.notEqual(t, undefined, `model ${sel} has no tier in this test; classify it`)
  return t
}
// The model plus every model a chain walk can reach from it, transitively. Returns {models, exempt}: models is the
// full closure (nothing is removed or skipped), exempt holds the models reached through an allowlisted
// Claude-counterpart edge. An exempt edge is still walked past: omp looks the next fallback up from the model
// that is active when a failure happens, so the counterpart's own chain applies once it fails too.
function reachable(sel, chainMap = chains) {
  const seen = new Set()
  const exempt = new Set()
  const walk = (s) => {
    if (seen.has(base(s))) return
    seen.add(base(s))
    for (const next of chainMap[base(s)] ?? []) {
      if (CLAUDE_TIER_FALLBACK[base(s)] === base(next)) exempt.add(base(next))
      walk(next)
    }
  }
  walk(sel)
  return { models: [...seen], exempt }
}
const setups = { "default setup": cfg.modelRoles ?? {}, ...Object.fromEntries(Object.entries(presets).map(([n, p]) => [n, p.modelRoles])) }

// The one setup-specific exception: claude-review, the high-risk reviewers' own role, may sit at (never above) the parent's
// tier under codex-sol, where JC wants those reviews on Sonnet (2026-12-31).
const EQUAL_OK_IN_SETUP = ["codex-sol | claude-review"]
const equalOk = (setup, role) => EQUAL_OK.includes(role) || EQUAL_OK_IN_SETUP.includes(`${setup} | ${role}`)
// Everything a role can reach that breaks the tier rule: not below default, or (where equalOk) above it.
const tierViolations = (setup, roles, role) => {
  const parent = tierOf(roles.default)
  return reachable(roles[role]).models.filter((m) => !(equalOk(setup, role) ? tierOf(m) <= parent : tierOf(m) < parent))
}
// Explicit exceptions to the tier rule, keyed by setup | role | model. Only a non-Claude tier model's matching Claude
// counterpart (small -> Haiku, work -> Sonnet, deep -> Opus, JC 2026-12-20) and what that counterpart's own chain
// reaches may appear here. The test fails on a violation missing from this list and on an entry that no longer applies.
const SONNET = "anthropic/claude-sonnet-5-5"
const SOL2 = "openai-codex/gpt-6.2-sol"
const OPUS = "anthropic/claude-opus-5-5"
const ASTRA = "openai-codex/gpt-6.3-astra"
const TIER_EXCEPTIONS = [
  ...["sub-work", "task", "smol"].flatMap((role) => [
    ["codex-sol", role, SONNET, "luna's first fallback is Sonnet, the same tier as the sol parent"],
    ["codex-sol", role, SOL2, "Sonnet's own chain falls back to gpt-6.2-sol, the parent itself"],
  ]),
  ["codex-sol", "sub-deep", OPUS, "gpt-6.1-sol's first fallback is Opus, a tier above the sol parent"],
  ["codex-sol", "sub-deep", ASTRA, "Opus's own chain falls back to gpt-6.3-astra, a tier above the sol parent"],
]
const exceptionKey = (setup, role, model) => `${setup} | ${role} | ${model}`
const excepted = new Set(TIER_EXCEPTIONS.map(([s, r, m]) => exceptionKey(s, r, m)))
const actualViolations = () => {
  const out = new Set()
  for (const [name, roles] of Object.entries(setups))
    for (const role of WORKER_ROLES) if (roles[role]) for (const m of tierViolations(name, roles, role)) out.add(exceptionKey(name, role, m))
  return out
}

test("every subagent role is at least one tier below default, fallbacks included", () => {
  for (const [name, roles] of Object.entries(setups)) {
    for (const role of WORKER_ROLES) {
      if (!roles[role]) continue
      for (const m of tierViolations(name, roles, role))
        assert.ok(excepted.has(exceptionKey(name, role, m)), `${name}: ${role} (${roles[role]}) can reach ${m}, not ${equalOk(name, role) ? "at or below" : "below"} default ${roles.default}`)
    }
  }
})

// Throws when the list misses a real violation, holds an entry that no longer applies, or holds anything but a
// Claude counterpart or a model that counterpart's own chain reaches.
const checkExceptionList = (list) => {
  const keys = new Set(list.map(([s, r, m]) => exceptionKey(s, r, m)))
  assert.equal(keys.size, list.length, "duplicate tier exception")
  const actual = actualViolations()
  for (const k of keys) assert.ok(actual.has(k), `stale tier exception: ${k}`)
  for (const k of actual) assert.ok(keys.has(k), `unlisted tier violation: ${k}`)
  for (const [name, role, model, reason] of list) {
    assert.ok(reason.length > 0, `${name} ${role} ${model} has no reason`)
    const counterpart = CLAUDE_TIER_FALLBACK[base(setups[name][role])]
    assert.ok(counterpart, `${name} ${role}: ${setups[name][role]} has no Claude counterpart`)
    assert.ok(reachable(counterpart).models.includes(model), `${name} ${role}: ${model} is neither ${counterpart} nor reached by its chain`)
  }
}

test("the tier exception list matches the real violations exactly", () => checkExceptionList(TIER_EXCEPTIONS))

test("a stale or missing tier exception fails the exact-list check", () => {
  assert.throws(() => checkExceptionList([...TIER_EXCEPTIONS, ["claude-opus", "sub-work", SONNET, "stale"]]), /stale tier exception/)
  assert.throws(() => checkExceptionList(TIER_EXCEPTIONS.slice(1)), /unlisted tier violation/)
  assert.throws(() => checkExceptionList(TIER_EXCEPTIONS.filter(([, r, m]) => !(r === "task" && m === SOL2))), /unlisted tier violation/)
})

test("claude-opus is the strongest Claude model at or below default's tier, and with sub-deep the only roles that may equal default", () => {
  const WANT = { "default setup": 2, "claude-opus": 2, "claude-fable-max": 2, "claude-fable-codex-workers": 2, "codex-astra-claude-workers": 2, "codex-sol": 1 }
  for (const [name, roles] of Object.entries(setups)) {
    assert.equal(provider(roles["claude-opus"]), "anthropic", name)
    assert.equal(tierOf(roles["claude-opus"]), WANT[name], `${name} claude-opus ${roles["claude-opus"]}`)
    assert.ok(tierOf(roles["claude-opus"]) <= tierOf(roles.default), name)
    for (const role of WORKER_ROLES.filter((r) => !equalOk(name, r)))
      if (roles[role]) assert.ok(tierOf(roles[role]) < tierOf(roles.default), `${name} ${role} must stay strictly below default`)
  }
})

test("sub-deep is gpt-6.1-sol:high where the parent is not Claude-led, and the preset's claude-opus otherwise", () => {
  const SOL = "openai-codex/gpt-6.1-sol:high"
  const WANT = { "default setup": SOL, "codex-sol": SOL, "codex-astra-claude-workers": SOL }
  for (const [name, roles] of Object.entries(setups)) {
    assert.equal(roles["sub-deep"], WANT[name] ?? roles["claude-opus"], `${name} sub-deep`)
    assert.ok(tierOf(roles["sub-deep"]) <= tierOf(roles.default), `${name} sub-deep above default`)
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

// Where the parent is not Claude, the small tier is always a free OpenCode Go model (JC, 2026-12-20).
// "Not Claude" comes from the default role's provider, so new presets are covered without a list.
test("sub-small is a free OpenCode Go model in every setup whose default is not Claude", () => {
  for (const [setup, roles] of Object.entries(setups)) {
    if (provider(String(roles.default)) === "anthropic") continue
    assert.match(String(roles["sub-small"]), /^opencode-go\/.+-free(:|$)/, `${setup} sub-small`)
  }
})

// Each tier falls back first to its matching Claude model: small -> Haiku, work -> Sonnet, deep -> Opus (JC, 2026-12-20).
test("the first fallback of each non-Claude tier model is its Claude counterpart", () => {
  assert.equal(chains["opencode-go/subq-savant-1.4-free"][0], "anthropic/claude-haiku-5-5")
  assert.equal(chains["openai-codex/gpt-5.6-luna"][0], "anthropic/claude-sonnet-5-5")
  assert.equal(chains["openai-codex/gpt-6.1-sol"][0], "anthropic/claude-opus-5-5")
  for (const [name, roles] of Object.entries(setups))
    for (const role of ["sub-small", "sub-work", "sub-deep"]) {
      const m = base(roles[role])
      if (provider(m) === "anthropic") continue
      assert.equal(chains[m]?.[0], CLAUDE_TIER_FALLBACK[m], `${name}: ${role} (${roles[role]}) first fallback`)
    }
})

// Rejected case: an edge that is not on the allowlist to an above-parent model still fails the walk.
test("a non-allowlisted edge to a model above the parent is not exempt", () => {
  const bad = { ...chains, "openai-codex/gpt-5.6-luna": ["anthropic/claude-opus-5-5", ...chains["openai-codex/gpt-5.6-luna"]] }
  const r = reachable("openai-codex/gpt-5.6-luna", bad)
  assert.ok(r.models.includes(OPUS), "opus must stay in the walk when luna lists it")
  assert.ok(!r.exempt.has(OPUS), "opus is not luna's allowlisted counterpart")
  assert.ok(r.models.some((m) => tierOf(m) >= tierOf(SOL2)))
  // an exception for Opus under luna is not on the exact list, so a luna chain listing Opus first is rejected
  assert.ok(!excepted.has(exceptionKey("codex-sol", "sub-work", OPUS)))
  // the real chain marks only sonnet as the counterpart, and the walk still continues past it to sol
  const real = reachable("openai-codex/gpt-5.6-luna")
  assert.deepEqual([...real.exempt], [SONNET])
  assert.ok(real.models.includes(SOL2), "the walk goes past the counterpart")
  // a model reached through both an exempt and a non-exempt edge is never dropped
  const both = reachable("openai-codex/gpt-5.6-luna", { ...chains, "openai-codex/gpt-5.6-luna": [SONNET, "opencode-go/gpt-5.6-luna", "anthropic/claude-haiku-5-5"], "opencode-go/gpt-5.6-luna": [SONNET] })
  assert.ok(both.models.includes(SONNET))
})

// Lookups exhaust the watcher-maintained no-training free pool before Claude Haiku.
test("lookup chains end at Haiku without a direct paid DeepSeek fallback", () => {
  assert.deepEqual(chains["opencode-go/subq-savant-1.4-free"], ["anthropic/claude-haiku-5-5"])
  assert.equal(chains["opencode-go/deepseek-v4.1-flash"], undefined)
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
    for (const [agent, defaults] of Object.entries(BUILTIN_DEFAULT_ROLES)) {
      const wanted = overrides[agent] ? unq(overrides[agent]).split(",").map((r) => r.trim().replace(/^@/, "")) : defaults
      assert.ok(wanted.length > 0, `${agent} has no model line and no override: it runs on the parent's model`)
      for (const role of wanted) {
        assert.ok(roles[role], `${name}: ${agent} uses role ${role}, which this setup leaves unset (it would run on the parent's model)`)
        for (const m of tierViolations(name, roles, role))
          assert.ok(excepted.has(exceptionKey(name, role, m)), `${name}: ${agent} via ${role} (${roles[role]}) can reach ${m}, not below default ${roles.default}`)
      }
    }
  }
})

// High-risk review runs on Sonnet through its own role, so claude-work (the fallback of every work agent) is not raised
// with it (JC, 2026-12-31). The reviewers are the sniffer and omp's bundled reviewer and security-reviewer.
test("only the high-risk reviewers use claude-review, Sonnet in every setup", () => {
  const rolesIn = (value) => unq(value).split(",").map((r) => r.trim().replace(/^@/, ""))
  const agents = join(dirname(file), "agents")
  const modelLine = (f) => /^model:\s*(.+)$/m.exec(readFileSync(join(agents, f), "utf8"))?.[1] ?? ""
  assert.deepEqual(rolesIn(modelLine("antipattern-sniffer.md")), ["claude-review", "claude-work"])
  for (const name of ["reviewer", "security-reviewer"])
    assert.deepEqual(rolesIn(cfg.task.agentModelOverrides[name]), ["claude-review", "claude-work", "sub-work"], name)
  assert.deepEqual(readdirSync(agents).filter((f) => f.endsWith(".md") && modelLine(f).includes("claude-review")), ["antipattern-sniffer.md"])
  for (const [name, roles] of Object.entries(setups)) assert.equal(base(roles["claude-review"]), SONNET, name)
  const sol = presets["codex-sol"].modelRoles
  assert.equal(base(sol["claude-work"]), "anthropic/claude-haiku-5-5")
  assert.deepEqual(EQUAL_OK_IN_SETUP, ["codex-sol | claude-review"])
  // the exception allows equal, never above, and claude-work has none
  assert.ok(tierViolations("codex-sol", { ...sol, "claude-review": OPUS }, "claude-review").includes(OPUS))
  assert.ok(tierViolations("codex-sol", { ...sol, "claude-work": SONNET }, "claude-work").includes(SONNET))
})
