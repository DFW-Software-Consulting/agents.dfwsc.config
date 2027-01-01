// Model routing of the omp agents: every agent names a role alias (never a provider or model id),
// the Claude-pinned agents use only Claude roles, the rest try the subagent role first.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "agents")
const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort()
const read = (f) => readFileSync(join(dir, f), "utf8")
const frontmatter = (f) => /^---\n([\s\S]*?)\n---\n/.exec(read(f))[1]
const modelOf = (f) => /^model:\s*(.*)$/m.exec(frontmatter(f))?.[1]
const rolesOf = (f) => (modelOf(f) ?? "").replace(/^"|"$/g, "").split(",").map((r) => r.trim())

const PINNED = { Plan: ["@sub-deep", "@claude-opus"], "antipattern-sniffer": ["@claude-review", "@claude-work"], orchestrator: ["@sub-deep", "@claude-opus"] }
const TIER = {
  small: ["Explore", "check", "codebase-locator"],
  deep: [],
  opus: [],
  // everything else is work tier
}

test("there are 19 agent files and nothing else in agents/", () => {
  assert.equal(readdirSync(dir).length, 19)
  assert.equal(files.length, 19)
})

test("every agent has a model made only of role aliases", () => {
  for (const f of files) {
    const m = modelOf(f)
    assert.ok(m, `${f} has no model line`)
    for (const r of rolesOf(f)) assert.match(r, /^@[a-z]+(-[a-z]+)*$/, `${f}: ${r}`)
  }
})

test("pinned agents use their fixed roles (antipattern-sniffer Claude only, Plan and orchestrator deep tier), all others try a subagent role first and fall back to Claude", () => {
  for (const f of files) {
    const name = f.replace(/\.md$/, "")
    const roles = rolesOf(f)
    if (PINNED[name]) assert.deepEqual(roles, PINNED[name], name)
    else {
      const tier = TIER.small.includes(name) ? "small" : "work"
      assert.deepEqual(roles, [`@sub-${tier}`, `@claude-${tier}`], name)
    }
  }
})

test("no agent file names a provider or a model id", () => {
  for (const f of files) {
    const text = read(f)
    assert.doesNotMatch(text, /\b(anthropic|openai|openai-codex|google|openrouter|huggingface)\//i, f)
    assert.doesNotMatch(text, /\b(gpt-\d|claude-(opus|sonnet|haiku|fable)-\d|gemini-\d)/i, f)
  }
})
