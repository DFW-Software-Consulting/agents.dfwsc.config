// Keep OMP package imports static so the compiled CLI's extension loader can resolve them.
import { readFileSync, statSync } from "node:fs"
import { SettingsManager } from "@oh-my-pi/pi-coding-agent"
import { cfgComposerPredictions } from "@oh-my-pi/pi-coding-agent/modes/settings"
import { mentionDispatchSelector } from "@oh-my-pi/pi-coding-agent/session/model-mention-syntax"
import { readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions"
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries"
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery"
import { cfgTaskAgentModelOverrides, cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings"
import { defaultConfigPath, defaultStateDir, loadState } from "../free-model-watch/watch.mjs"
import { cachedApprovedFreeModels, type ApprovedFreeCache, type TaskRouting } from "./task-routing.ts"

const approvedFreeByCwd = new Map<string, ApprovedFreeCache>()

function fileSignature(path: string): string {

  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch {
    return "missing"
  }

}

// The session's effective composer.predictions, for the merge-approval record.
export async function readPredictions(cwd: string): Promise<boolean> {
  const settings = SettingsManager.create(cwd)
  await settings.reloadFromDisk()
  return cfgComposerPredictions.get(settings)
}

export async function readTaskRouting(cwd: string, modelMentionEntries?: () => readonly SessionEntry[]): Promise<TaskRouting> {
  // The compatibility API is scoped to this extension handler's session, unlike
  // Settings.instance or the YAML on disk, which can both miss an active preset.
  const settings = SettingsManager.create(cwd)
  await settings.reloadFromDisk()
  const { agents } = await discoverAgents(cwd)
  const tagged = modelMentionEntries && readModelMentions(modelMentionEntries())
  const configPath = defaultConfigPath()
  const statePath = `${defaultStateDir()}/state.json`
  const cache = approvedFreeByCwd.get(cwd) ?? {}
  let approved: ReadonlySet<string>
  try {
    approved = cachedApprovedFreeModels(
      cache,
      fileSignature(configPath),
      fileSignature(statePath),
      () => readFileSync(configPath, "utf8"),
      () => loadState(defaultStateDir()),
    )
  } catch {
    // Missing or malformed local watcher state leaves the conservative seed classification in place.
    approved = new Set()
  }
  approvedFreeByCwd.set(cwd, cache)
  return {
    agents: tagged?.length ? [...agents, ...tagged.map((entry) => ({ name: entry.agent, model: [mentionDispatchSelector(entry)] }))] : agents,
    modelRoles: settings.getModelRoles(),
    agentModelOverrides: cfgTaskAgentModelOverrides.get(settings),
    disabledAgents: cfgTaskDisabledAgents.get(settings),
    approvedFreeModels: approved,
  }
}
