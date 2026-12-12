#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const configPaths = ["global.opencode.json", "opencode.json", "../../opencode.json"]
const deprecatedTopLevel = new Set([
  "provider",
  "agent",
  "plugin",
  "command",
  "permission",
  "snapshot",
  "attachment",
  "small_model",
  "autoupdate",
  "subagent_depth",
])

const fail = (message) => {
  throw new Error(message)
}

const configs = configPaths.map((name) => {
  const value = JSON.parse(readFileSync(join(root, name), "utf8"))
  for (const key of Object.keys(value)) {
    if (deprecatedTopLevel.has(key)) fail(`${name} retains deprecated top-level field ${key}`)
  }
  if (!Array.isArray(value.plugins)) fail(`${name} must use the V2 plugins array`)
  if (!value.mcp?.servers) fail(`${name} must use mcp.servers`)
  if (name !== "global.opencode.json" && (value.agents || value.model || value.default_agent)) {
    fail(`${name} duplicates global model or agent defaults`)
  }
  if (JSON.stringify(value.plugins).toLowerCase().includes("plannotator")) fail(`${name} loads a retired plugin`)
  return [name, value]
})

const globalConfig = configs.find(([name]) => name === "global.opencode.json")[1]
if (globalConfig.mcp.servers.slack) fail("Slack MCP must stay disabled until credentials are intentionally configured")
if (!globalConfig.policies.some((p) => p.action === "skill.use" && p.resource === "plannotator*" && p.effect === "deny")) {
  fail("Removed skills must also be blocked in compatibility discovery paths")
}

// Machine-specific MCP values stay as env placeholders; live values come from the local environment.
const portableMcpValues = [
  ["supabase", (s) => s.command?.includes("--project-ref={env:SUPABASE_MCP_PROJECT_REF}")],
  ["supabase-oauth", (s) => s.url?.includes("project_ref={env:SUPABASE_MCP_PROJECT_REF}&")],
  ["supabase", (s) => s.environment?.SUPABASE_ACCESS_TOKEN === "{env:SUPABASE_ACCESS_TOKEN}"],
  ["brain", (s) => s.url === "{env:BRAIN_MCP_URL}"],
  ["github", (s) => ["GITHUB_PERSONAL_ACCESS_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"].every((k) => s.environment?.[k] === "{env:GITHUB_TOKEN}")],
  ["nextcloud", (s) =>
    s.environment?.NEXTCLOUD_HOST === "{env:NEXTCLOUD_URL}" &&
    s.environment?.NEXTCLOUD_USERNAME === "{env:NEXTCLOUD_USER}" &&
    s.environment?.NEXTCLOUD_PASSWORD === "{env:NEXTCLOUD_PASSWORD}"],
  ["coolify", (s) =>
    s.environment?.COOLIFY_BASE_URL === "{env:COOLIFY_URL}" && s.environment?.COOLIFY_ACCESS_TOKEN === "{env:COOLIFY_TOKEN}"],
]
for (const [server, ok] of portableMcpValues) {
  const value = globalConfig.mcp.servers[server]
  if (!value || !ok(value)) fail(`global.opencode.json mcp.servers.${server} must use its {env:...} placeholder, not a literal`)
}
if (globalConfig.providers?.openai?.settings?.apiKey !== "{env:OPENAI_API_KEY}") fail("OpenAI key must use an environment placeholder")
if (globalConfig.default_agent !== "build") fail("Build must be the default")
if (globalConfig.model !== "claude-agent/sonnet" || globalConfig.agents?.build?.model !== "claude-agent/sonnet") fail("The coordinator (Build) must run on claude-agent/sonnet")
if (globalConfig.model.includes("#")) fail("Root model must not contain a variant")
if (globalConfig.providers?.["claude-agent"]?.settings?.configDir !== "~/.claude-personal") fail("Preserve personal Claude account selection")

for (const entry of globalConfig.plugins) {
  const target = typeof entry === "string" ? entry : entry.package
  if (!target?.startsWith("./")) continue
  const path = resolve(root, target)
  if (!statSync(path).isDirectory()) fail(`local plugin is not a directory: ${target}`)
}
for (const name of ["safety-guard", "dfwsc-reviewer-route", "delegate-gate", "model-router"]) {
  const path = join(root, "plugins", name)
  if (!statSync(path).isDirectory()) fail(`required V2 plugin directory is missing: plugins/${name}`)
}

for (const name of readdirSync(join(root, "agents"))) {
  if (!name.endsWith(".md")) continue
  const text = readFileSync(join(root, "agents", name), "utf8")
  const end = text.indexOf("\n---\n", 4)
  const frontmatter = text.slice(4, end)
  if (/^model:/m.test(frontmatter)) fail(`${name} duplicates the central model assignments`)
  if (["orchestrator.md", "orchestrator-mixed.md", "working.md"].includes(name)) fail(`${name} is retired`)
  if (/^permission:/m.test(frontmatter)) fail(`${name} retains V1 permission frontmatter`)
  if (/^\s+(bash|task):/m.test(frontmatter)) fail(`${name} retains a V1 permission action`)
  if (!/^permissions:/m.test(frontmatter)) fail(`${name} has no V2 permissions array`)
}

// Model router: routes.json must be well formed, name only known agents, and use ids from the model catalog.
const routes = JSON.parse(readFileSync(join(root, "plugins/model-router/routes.json"), "utf8"))
if (JSON.stringify(routes.order) !== JSON.stringify(["openai", "opencode-go", "claude-agent"])) fail("routes.json order must be openai, opencode-go, claude-agent")
const agentFiles = new Set(readdirSync(join(root, "agents")).filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3)))
const knownAgent = (name) => agentFiles.has(name) || Boolean(globalConfig.agents?.[name])
for (const name of routes.pinned) if (routes.agents[name]) fail(`routes.json agent ${name} is both pinned and routed`)
for (const name of ["dfwsc-reviewer", "antipattern-sniffer", "spec-reviewer"]) if (!routes.pinned.includes(name)) fail(`routes.json must pin ${name}`)
for (const [name, entry] of Object.entries(routes.agents)) {
  if (!knownAgent(name)) fail(`routes.json routes unknown agent ${name}`)
  if (!routes.tiers[entry.tier]) fail(`routes.json agent ${name} uses unknown tier ${entry.tier}`)
}
const routeIds = [
  ...Object.values(routes.tiers).flatMap((tier) => Object.values(tier)),
  ...Object.values(routes.agents).flatMap((entry) => Object.values(entry.models ?? {})),
]
for (const family of routes.order) {
  for (const [tier, ids] of Object.entries(routes.tiers)) if (!ids[family]?.startsWith(`${family}/`)) fail(`routes.json tier ${tier} lacks a ${family} model`)
}
const catalogs = [["captured catalog fixture", readFileSync(join(root, "test/fixtures/opencode-models.txt"), "utf8")]]
if (process.env.OPENCODE_MODELS_LIVE === "1") {
  // Zero-token command; set OPENCODE_MODELS_LIVE=1 to also check the installed catalog.
  catalogs.push(["live `opencode models`", execFileSync("opencode", ["models"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })])
}
for (const [label, text] of catalogs) {
  const known = new Set(text.split("\n").map((line) => line.trim()).filter(Boolean))
  for (const id of routeIds) if (!known.has(id)) fail(`routes.json model ${id} is not in the ${label}`)
}

// Built-in Build retains the project-required workflow without a custom coordinator.
const instructions = readFileSync(join(root, "AGENTS.md"), "utf8")
for (const phrase of ['dfwsc-workflow-state.mjs --cwd "', "Never fall back to the generic workflow", "two fix rounds", "dfwsc-stack verify"]) {
  if (!instructions.includes(phrase)) fail(`Global instructions lack ${phrase}`)
}
// Activation must link the local plugins and the preflight tool the prompts call.
const setup = readFileSync(resolve(root, "../../setup-agent-configs.sh"), "utf8")
for (const [source, target] of [
  ["plugins", "plugins"],
  ["tools/dfwsc-workflow-state.mjs", "tools/dfwsc-workflow-state.mjs"],
]) {
  if (!setup.includes(`link_path "$repo_root/ai-code-agents/opencode/${source}" "$HOME/.config/opencode/${target}"`)) {
    fail(`setup-agent-configs.sh does not link ${source}`)
  }
}
for (const [name, value] of configs.filter(([name]) => name === "global.opencode.json")) {
  const reviewer = value.agents?.["dfwsc-reviewer"]
  if (!reviewer) fail(`${name} has no dfwsc-reviewer binding`)
  if (reviewer.mode !== "subagent") fail(`${name} dfwsc-reviewer placeholder must be a subagent`)
  if (reviewer.model !== "claude-agent/sonnet") fail(`${name} dfwsc-reviewer must bind claude-agent/sonnet`)
  const [first, ...rest] = reviewer.permissions ?? []
  if (first?.action !== "*" || first?.resource !== "*" || first?.effect !== "deny" || rest.length) {
    fail(`${name} dfwsc-reviewer placeholder must be exactly one deny-all permission`)
  }
}

const wildcard = (pattern, value) => {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".")
  if (new RegExp(`^${source}$`).test(value)) return true
  return pattern.endsWith(" *") && wildcard(pattern.slice(0, -2), value)
}

const policyEffect = (resource) => {
  let effect = "allow"
  for (const statement of globalConfig.policies) {
    if (statement.action === "tool.use" && wildcard(statement.resource, resource)) effect = statement.effect
  }
  return effect
}

const blocked = [
  "shell:git commit --no-verify -m test",
  "shell:git commit -n -m test",
  "shell:HUSKY=0 git commit -m test",
  "shell:SKIP=lint git commit -m test",
  "shell:git -c core.hooksPath=/dev/null commit -m test",
  "shell:git push --force origin feature",
  "shell:git push origin +HEAD:main",
  "shell:git push origin :main",
  "shell:git push --mirror",
  "shell:git push --delete origin feature",
  "shell:git reset --hard HEAD",
  "shell:git clean -fd",
  "shell:git config core.hooksPath /dev/null",
  "shell:git commit -nm x",
  "shell:git commit -an -m x",
  "shell:git commit -sn -m x",
  "shell:git push -fu origin b",
  "shell:git push -uf origin b",
  "shell:cat .env.example .env",
  "shell:cat .env .env.example",
  "shell:cat .env.example",
]
for (const resource of blocked) {
  if (policyEffect(resource) !== "deny") fail(`required hard deny is not covered: ${resource}`)
}

const allowed = [
  "shell:git status --short",
  "shell:git diff --stat",
  "shell:git fetch origin",
  "shell:git switch -c feature",
  "shell:git branch feature",
  "shell:git commit -m test",
  'shell:git commit -am "message"',
  "shell:git push origin feature",
  "shell:git push -u origin feature",
]
for (const resource of allowed) {
  if (policyEffect(resource) === "deny") fail(`ordinary Git command is overblocked: ${resource}`)
}

console.log("OpenCode V2 config validation passed")
