#!/usr/bin/env node

import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const configPaths = ["global.opencode.json", "opencode.json"]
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
  return [name, value]
})

const globalConfig = configs.find(([name]) => name === "global.opencode.json")[1]
if (globalConfig.mcp.servers.slack) fail("Slack MCP must stay disabled until credentials are intentionally configured")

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
for (const [name, value] of configs) {
  if (value.providers?.openai?.settings?.apiKey !== "{env:OPENAI_API_KEY}") fail(`${name} providers.openai apiKey must be {env:OPENAI_API_KEY}`)
}

for (const entry of globalConfig.plugins) {
  const target = typeof entry === "string" ? entry : entry.package
  if (!target?.startsWith("./")) continue
  const path = resolve(root, target)
  if (!statSync(path).isDirectory()) fail(`local plugin is not a directory: ${target}`)
}
for (const name of ["free-mode", "mixed-model-guard", "safety-guard", "dfwsc-reviewer-route"]) {
  const path = join(root, "plugins", name)
  if (!statSync(path).isDirectory()) fail(`required V2 plugin directory is missing: plugins/${name}`)
}

for (const name of readdirSync(join(root, "agents"))) {
  if (!name.endsWith(".md")) continue
  const text = readFileSync(join(root, "agents", name), "utf8")
  const end = text.indexOf("\n---\n", 4)
  const frontmatter = text.slice(4, end)
  if (/^permission:/m.test(frontmatter)) fail(`${name} retains V1 permission frontmatter`)
  if (/^\s+(bash|task):/m.test(frontmatter)) fail(`${name} retains a V1 permission action`)
  if (!/^permissions:/m.test(frontmatter)) fail(`${name} has no V2 permissions array`)
}

// The project-installed DFWSC reviewer: both coordinators allow it by exact name only,
// and each config map carries a deny-all placeholder holding the personal model binding.
for (const name of ["orchestrator.md", "orchestrator-mixed.md"]) {
  const text = readFileSync(join(root, "agents", name), "utf8")
  const frontmatter = text.slice(4, text.indexOf("\n---\n", 4))
  const subagentResources = [...frontmatter.matchAll(/- action: "subagent"\n\s+resource: "([^"]+)"\n\s+effect: (\w+)/g)]
  const allowed = subagentResources.filter(([, , effect]) => effect === "allow").map(([, resource]) => resource)
  if (!allowed.includes("dfwsc-reviewer")) fail(`${name} does not allow the dfwsc-reviewer subagent`)
  const wild = allowed.filter((resource) => /[*?]/.test(resource))
  if (wild.length) fail(`${name} allows wildcard subagents: ${wild.join(", ")}`)
  if (!text.includes('dfwsc-workflow-state.mjs --cwd "')) fail(`${name} does not run the DFWSC workflow preflight with a quoted --cwd`)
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
for (const [name, value] of configs) {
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
