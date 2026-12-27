// The bridge checks configured routes, not provider availability or which candidate eventually runs.
type Selectors = string | readonly string[]
export type TaskRouting = {
  agents: readonly { name: string; model?: Selectors }[]
  modelRoles: Readonly<Record<string, string>>
  agentModelOverrides?: Readonly<Record<string, Selectors>>
  disabledAgents?: readonly string[]
  approvedFreeModels?: ReadonlySet<string>
}

function selectors(value?: Selectors): string[] {
  return (typeof value === "string" ? value.split(",") : value?.flatMap((entry) => entry.split(",")) ?? []).map((s) => s.trim()).filter(Boolean)
}

function configuredCandidates(input: Selectors | undefined, roles: TaskRouting["modelRoles"]): { models: Set<string> } | { problem: string } {
  const models = new Set<string>()
  const path = new Set<string>()
  const expand = (value?: Selectors): string | undefined => {
    for (const selector of selectors(value)) {
      const alias = selector.split(":", 1)[0]
      const role = alias === "*" ? "default" : alias.startsWith("@") ? alias.slice(1) : alias.startsWith("pi/") ? alias.slice(3) : undefined
      if (role === undefined) {
        models.add(selector)
        continue
      }
      if (!Object.hasOwn(roles, role) || !roles[role]?.trim()) return `uses unmapped role \`@${role}\` in effective \`modelRoles\`. Configure it in the active settings or preset, or choose another agent.`
      if (path.has(role)) return `uses a circular \`@${role}\` mapping in effective \`modelRoles\`. Fix the active mapping or choose another agent.`
      path.add(role)
      const problem = expand(roles[role])
      path.delete(role)
      if (problem) return problem
    }
  }
  const problem = expand(input)
  return problem ? { problem } : { models }
}

// Deliberately classify concrete managed small model families, not role names: a preset can
// point @sub-small at a larger model. Free models beyond the seed model are small only when
// the local watcher state and config explicitly approve their exact id.
const smallModel = /^(?:(?:anthropic\/)?claude-haiku-\d+(?:[-.][\w]+)*|(?:(?:openai-codex|opencode-go)\/)?gpt-(?:5\.6|6)-luna|opencode-go\/deepseek-v4\.1-flash|opencode-go\/subq-savant-1\.4-free)(?::[\w-]+)?$/i
const freeModelId = /^opencode-go\/([A-Za-z0-9][A-Za-z0-9._-]{0,80})(?::[\w-]+)?$/i

export function approvedFreeModels(configText: string, state: unknown): Set<string> {
  const watchLines: string[] = []
  let inWatch = false
  for (const line of configText.split(/\r?\n/)) {
    if (/^\s*freeModelWatch:\s*$/.test(line)) inWatch = true
    else if (inWatch && /^\S/.test(line)) inWatch = false
    if (inWatch) watchLines.push(line)
  }
  const allowTrains = watchLines.some((line) => /^\s+allowTrains:\s*(["']?)(?:true|yes|on)\1\s*(?:#.*)?$/i.test(line))
  const configured = new Set<string>()
  for (const match of configText.matchAll(/\bopencode-go\/([A-Za-z0-9][A-Za-z0-9._-]{0,80})(?::[\w-]+)?/gi)) configured.add(match[1].toLowerCase())
  const models = state && typeof state === "object" && !Array.isArray(state) && "models" in state
    ? (state as { models?: unknown }).models
    : undefined
  const out = new Set<string>()
  if (!models || typeof models !== "object" || Array.isArray(models)) return out
  for (const [id, entry] of Object.entries(models)) {
    if (!configured.has(id.toLowerCase()) || !entry || typeof entry !== "object") continue
    const metadata = entry as { terms?: unknown; tools?: unknown; deprecated?: unknown }
    if (typeof metadata.tools !== "boolean" || typeof metadata.deprecated !== "boolean") continue
    if (metadata.tools !== true || metadata.deprecated === true) continue
    if (metadata.terms === "no-training" || (allowTrains && metadata.terms === "trains")) out.add(`opencode-go/${id}`.toLowerCase())
  }
  return out
}
export type ApprovedFreeCache = {
  configSignature?: string
  stateSignature?: string
  models?: ReadonlySet<string>
}

export function cachedApprovedFreeModels(
  cache: ApprovedFreeCache,
  configSignature: string,
  stateSignature: string,
  configText: () => string,
  state: () => unknown,
): ReadonlySet<string> {
  if (cache.models && cache.configSignature === configSignature && cache.stateSignature === stateSignature) return cache.models
  const models = approvedFreeModels(configText(), state())
  cache.configSignature = configSignature
  cache.stateSignature = stateSignature
  cache.models = models
  return models
}
const reasonLabel = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*|__)?model\s+reason(?:\*\*|__)?\s*:\s*(.*)$/i
const placeholder = /^(?:todo|tbd|na|n\/a|none|placeholder|fixme)$/
const filler = /^(?:sonnet|opus|haiku|fable|inherit|luna|sol|astra|model|suggested|default|the|for|this|agent|a|is|why|reason)$/
const reasonWord = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}/]/gu, "")

function hasModelReason(text: string, models: Set<string>, agent: string): boolean {
  let fence: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (marker) {
      if (!fence) fence = marker[1]
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined
      continue
    }
    if (fence) continue
    const reason = reasonLabel.exec(line)?.[1]
    if (!reason || /<[^>]*>/.test(reason)) continue
    const words = reason.split(/\s+/).map(reasonWord).filter(Boolean)
    if (words.length < 4 || placeholder.test(words[0])) continue
    const names = new Set([reasonWord(agent)])
    for (const model of models) {
      const bare = model.split(":", 1)[0]
      names.add(reasonWord(bare))
      names.add(reasonWord(bare.slice(bare.lastIndexOf("/") + 1)))
    }
    if (words.some((word) => !filler.test(word) && !names.has(word))) return true
  }
  return false
}
function isSmallModel(model: string, approvedFree: ReadonlySet<string> | undefined): boolean {
  if (smallModel.test(model)) return true
  const match = freeModelId.exec(model)
  return Boolean(match && approvedFree?.has(`opencode-go/${match[1].toLowerCase()}`))
}


export function taskRoutingProblem(routing: TaskRouting, agentName: string, context: string | undefined, text: string | readonly string[]): string | undefined {
  const agent = routing.agents.find((candidate) => candidate.name === agentName)
  if (!agent) return `names unknown agent \`${agentName}\` in the discoverable OMP agent definitions. Choose an installed agent type.`
  if (routing.disabledAgents?.includes(agentName)) return `names agent \`${agentName}\`, which is disabled in OMP settings. Choose an enabled agent type.`
  const overrides = routing.agentModelOverrides
  const override = overrides && Object.hasOwn(overrides, agentName) ? overrides[agentName] : undefined
  const overrideSelectors = selectors(override)
  const configured = overrideSelectors.length ? overrideSelectors : selectors(agent.model)
  const candidates = configuredCandidates(configured, routing.modelRoles)
  if ("problem" in candidates) return `for agent \`${agentName}\` ${candidates.problem}`
  // Core treats a lone frontmatter @default (or its aliases) as inheritance,
  // even when the default role maps to a small model and the parent model does not.
  const inherits = !overrideSelectors.length && configured.length === 1 && /^(?:@default|pi\/default|\*)$/.test(configured[0])
  if (candidates.models.size && !inherits) {
    let allSmall = true
    for (const model of candidates.models) {
      if (isSmallModel(model, routing.approvedFreeModels)) continue
      allSmall = false
      break
    }
    if (allSmall) return undefined
  }
  if ((context && hasModelReason(context, candidates.models, agentName)) || (typeof text === "string"
    ? hasModelReason(text, candidates.models, agentName)
    : text.some((step) => hasModelReason(step, candidates.models, agentName)))) return undefined
  return `for agent \`${agentName}\` needs a \`Model reason:\` line explaining why a small agent is insufficient. Add it on its own line, not at the end of another sentence, in that item's \`task\` or the shared \`context\`: \`Model reason: <why a small agent cannot do this>\` (replace the placeholder with a real reason of at least four words; no placeholders or fenced examples).`
}
