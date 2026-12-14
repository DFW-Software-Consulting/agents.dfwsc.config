// Keep OMP package imports static so the compiled CLI's extension loader can resolve them.
import { SettingsManager } from "@oh-my-pi/pi-coding-agent"
import { mentionDispatchSelector } from "@oh-my-pi/pi-coding-agent/session/model-mention-syntax"
import { readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions"
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries"
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery"
import { cfgTaskAgentModelOverrides, cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings"
import type { TaskRouting } from "./task-routing.ts"

export async function readTaskRouting(cwd: string, modelMentionEntries?: () => readonly SessionEntry[]): Promise<TaskRouting> {
  // The compatibility API is scoped to this extension handler's session, unlike
  // Settings.instance or the YAML on disk, which can both miss an active preset.
  const settings = SettingsManager.create(cwd)
  await settings.reloadFromDisk()
  const { agents } = await discoverAgents(cwd)
  const tagged = modelMentionEntries && readModelMentions(modelMentionEntries())
  return {
    agents: tagged?.length ? [...agents, ...tagged.map((entry) => ({ name: entry.agent, model: [mentionDispatchSelector(entry)] }))] : agents,
    modelRoles: settings.getModelRoles(),
    agentModelOverrides: cfgTaskAgentModelOverrides.get(settings),
    disabledAgents: cfgTaskDisabledAgents.get(settings),
  }
}
